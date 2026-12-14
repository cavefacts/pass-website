const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");

const sql = neon(process.env.DATABASE_URL || process.env.POSTGRES_URL);

// Spam limits for readers' comments; the author's own comments skip them.
const MAX_LINKS = 2; // links allowed in one comment
const MAX_PER_VISITOR = 5; // comments from one IP address in 10 minutes
const MAX_SITE_WIDE = 30; // comments from everyone in 10 minutes

let tableReady;

// Set up the table once per server instance rather than on every request.
function ensureTable() {
  if (!tableReady) {
    tableReady = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS comments (
          id SERIAL PRIMARY KEY,
          chapter_slug VARCHAR(50) NOT NULL,
          author_name VARCHAR(100) NOT NULL,
          comment_text TEXT NOT NULL,
          is_author BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comments_chapter
        ON comments(chapter_slug)
      `;
      await sql`ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_author BOOLEAN DEFAULT FALSE`;
      await sql`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ip_hash VARCHAR(64)`;
      // Replies point at the comment they answer; top-level comments leave it empty.
      await sql`ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INTEGER`;
      // Whether the author has seen a comment yet. Comments that were already
      // there when this column was added count as seen.
      await sql`ALTER TABLE comments ADD COLUMN IF NOT EXISTS read_by_author BOOLEAN DEFAULT TRUE`;
    })().catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

function isAdmin(key) {
  return Boolean(key && process.env.ADMIN_KEY && key === process.env.ADMIN_KEY);
}

function countLinks(s) {
  return (s.match(/https?:\/\/\S+|www\.\S+/gi) || []).length;
}

// Tells visitors apart for rate limiting. Only a salted hash of the IP
// address is stored, never the address itself.
function visitorHash(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = req.headers["x-real-ip"] || forwarded;
  return crypto
    .createHash("sha256")
    .update(`${process.env.ADMIN_KEY || ""}|${ip}`)
    .digest("hex");
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Admin-Key");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  try {
    await ensureTable();

    // The author's new-comment list. The key travels in a header so it stays
    // out of request logs.
    if (req.method === "GET" && req.query.unread !== undefined) {
      if (!isAdmin(req.headers["x-admin-key"])) {
        return res.status(403).json({ error: "Unauthorized" });
      }
      const rows = await sql`
        SELECT id, chapter_slug, author_name, LEFT(comment_text, 200) AS comment_text, created_at
        FROM comments
        WHERE read_by_author = FALSE
        ORDER BY created_at DESC
        LIMIT 200
      `;
      return res.status(200).json({ comments: rows });
    }

    if (req.method === "GET") {
      const chapter = req.query.chapter;
      if (!chapter || !/^[a-z0-9-]+$/.test(chapter)) {
        return res.status(400).json({ error: "Invalid chapter slug" });
      }

      const rows = await sql`
        SELECT id, parent_id, author_name, comment_text, is_author, created_at
        FROM comments
        WHERE chapter_slug = ${chapter}
        ORDER BY created_at ASC
      `;

      return res.status(200).json({ comments: rows });
    }

    // Marks comments as seen by the author: a list of ids, or all of them.
    if (req.method === "POST" && (req.body || {}).action === "mark_read") {
      const { admin_key, ids, all } = req.body;
      if (!isAdmin(admin_key)) {
        return res.status(403).json({ error: "Unauthorized" });
      }
      if (all === true) {
        await sql`UPDATE comments SET read_by_author = TRUE WHERE read_by_author = FALSE`;
      } else {
        const list = (Array.isArray(ids) ? ids : [])
          .filter((id) => /^\d+$/.test(String(id)))
          .map(Number)
          .slice(0, 500);
        if (list.length > 0) {
          await sql`UPDATE comments SET read_by_author = TRUE WHERE id = ANY(${list})`;
        }
      }
      return res.status(200).json({ ok: true });
    }

    if (req.method === "POST") {
      const { chapter, name, text, admin_key, website, parent_id } = req.body || {};

      if (!chapter || !/^[a-z0-9-]+$/.test(chapter)) {
        return res.status(400).json({ error: "Invalid chapter slug" });
      }
      if (typeof name !== "string" || name.trim().length === 0 || name.length > 100) {
        return res.status(400).json({ error: "Name is required (max 100 chars)" });
      }
      if (typeof text !== "string" || text.trim().length === 0 || text.length > 5000) {
        return res.status(400).json({ error: "Comment is required (max 5000 chars)" });
      }
      // A hidden form field that people never see but form-filling bots fill in.
      if (website) {
        return res.status(400).json({ error: "Comment rejected as possible spam" });
      }

      let parentId = null;
      if (parent_id !== undefined && parent_id !== null && parent_id !== "") {
        if (!/^\d+$/.test(String(parent_id))) {
          return res.status(400).json({ error: "Invalid reply" });
        }
        const [parent] = await sql`
          SELECT id FROM comments WHERE id = ${parent_id} AND chapter_slug = ${chapter}
        `;
        if (!parent) {
          return res.status(400).json({ error: "The comment you're replying to no longer exists" });
        }
        parentId = parent.id;
      }

      const authorFlag = isAdmin(admin_key);
      const ipHash = visitorHash(req);

      if (!authorFlag) {
        if (countLinks(name) > 0) {
          return res.status(400).json({ error: "Names can't contain links" });
        }
        if (countLinks(text) > MAX_LINKS) {
          return res.status(400).json({ error: `Comments can include at most ${MAX_LINKS} links` });
        }

        const [recent] = await sql`
          SELECT
            (COUNT(*) FILTER (WHERE ip_hash = ${ipHash}))::int AS from_visitor,
            COUNT(*)::int AS site_wide
          FROM comments
          WHERE created_at > NOW() - INTERVAL '10 minutes'
        `;
        if (recent.from_visitor >= MAX_PER_VISITOR || recent.site_wide >= MAX_SITE_WIDE) {
          return res.status(429).json({ error: "Too many comments right now. Please try again in a few minutes." });
        }
      }

      const rows = await sql`
        INSERT INTO comments (chapter_slug, parent_id, author_name, comment_text, is_author, ip_hash, read_by_author)
        VALUES (${chapter}, ${parentId}, ${name.trim()}, ${text.trim()}, ${authorFlag}, ${ipHash}, ${authorFlag})
        RETURNING id, parent_id, author_name, comment_text, is_author, created_at
      `;
      // Answering a comment means the author has seen it.
      if (authorFlag && parentId) {
        await sql`UPDATE comments SET read_by_author = TRUE WHERE id = ${parentId}`;
      }

      return res.status(201).json({ comment: rows[0] });
    }

    if (req.method === "DELETE") {
      const { id, admin_key } = req.body || {};
      const qId = req.query.id;
      const qKey = req.query.admin_key;
      const commentId = id || qId;
      const key = admin_key || qKey;

      if (!isAdmin(key)) {
        return res.status(403).json({ error: "Unauthorized" });
      }
      if (!commentId || !/^\d+$/.test(String(commentId))) {
        return res.status(400).json({ error: "Comment ID required" });
      }

      // Replies to a deleted comment move up a level instead of disappearing with it.
      const [gone] = await sql`DELETE FROM comments WHERE id = ${commentId} RETURNING parent_id`;
      if (gone) {
        await sql`UPDATE comments SET parent_id = ${gone.parent_id} WHERE parent_id = ${commentId}`;
      }
      return res.status(200).json({ deleted: true });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("Comments API error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
};
