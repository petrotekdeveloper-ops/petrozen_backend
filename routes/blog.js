const express = require('express');
const adminAuth = require('../middleware/adminAuth');
const Blog = require('../models/blog');
const { filePathFromPublicUrl, uploadedFileUrl, tryDeleteFile, uploadFieldsFor } = require('../utils/uploads');

const router = express.Router();

const MAX_IMAGES = 15;
const blogUpload = uploadFieldsFor('blog', [
  { name: 'featuredImage', maxCount: 1 },
  { name: 'images', maxCount: MAX_IMAGES }
]);

// Uploaded file URLs from a multipart request, split by field.
function uploadedUrls(req) {
  const files = req.files && typeof req.files === 'object' ? req.files : {};
  const toUrls = (list) => (Array.isArray(list) ? list : []).map((f) => uploadedFileUrl(f)).filter(Boolean);
  return { featured: toUrls(files.featuredImage)[0] || '', gallery: toUrls(files.images) };
}

function deleteUrls(urls) {
  for (const u of urls) if (u) tryDeleteFile(filePathFromPublicUrl(u));
}
const PUBLIC_FILTER = { published: { $ne: false } };

function itemImageUrls(item) {
  if (!item) return [];
  const imgs = item.images;
  return Array.isArray(imgs) ? imgs.filter(Boolean) : [];
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'on', 'yes'].includes(String(value).toLowerCase());
}

// Posts created before slugs existed get one the first time the blog is read.
let backfillPromise = null;
function ensureSlugs() {
  if (!backfillPromise) {
    backfillPromise = (async () => {
      const missing = await Blog.find({ $or: [{ slug: { $exists: false } }, { slug: null }, { slug: '' }] });
      for (const doc of missing) {
        // eslint-disable-next-line no-await-in-loop
        await doc.save();
      }
    })().catch((err) => {
      backfillPromise = null;
      console.error('Blog slug backfill failed', err);
    });
  }
  return backfillPromise;
}

// Applies a requested slug (admin-edited) or keeps/creates one; always unique.
async function applySlug(item, requested) {
  if (requested === undefined) return;
  const clean = Blog.toSlug(requested);
  if (!clean) return;
  if (clean === item.slug) return;
  item.slug = await Blog.uniqueSlugFor(clean, item._id);
}

// GET /api/blog – published posts, newest first. Optional ?page=&limit=
router.get('/', async (req, res) => {
  try {
    await ensureSlugs();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 0, 0), 50);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const query = Blog.find(PUBLIC_FILTER).sort({ publishedAt: -1, createdAt: -1 });
    if (limit) query.skip((page - 1) * limit).limit(limit);

    const [items, total] = await Promise.all([query, Blog.countDocuments(PUBLIC_FILTER)]);
    return res.json({
      items,
      total,
      page: limit ? page : 1,
      pages: limit ? Math.max(Math.ceil(total / limit), 1) : 1
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to list blogs' });
  }
});

// GET /api/blog/admin/all (admin) – every post including drafts
router.get('/admin/all', adminAuth, async (req, res) => {
  try {
    await ensureSlugs();
    const items = await Blog.find().sort({ createdAt: -1 });
    return res.json({ items });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to list blogs' });
  }
});

// GET /api/blog/slug/:slug – one published post plus a few recent others
router.get('/slug/:slug', async (req, res) => {
  try {
    await ensureSlugs();
    const slug = String(req.params.slug || '').toLowerCase();
    const item = await Blog.findOne({ slug, ...PUBLIC_FILTER });
    if (!item) return res.status(404).json({ message: 'Blog not found' });

    const related = await Blog.find({ _id: { $ne: item._id }, ...PUBLIC_FILTER })
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(3);
    return res.json({ item, related });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load blog' });
  }
});

// GET /api/blog/:id (admin) – by id, drafts included
router.get('/:id', adminAuth, async (req, res) => {
  try {
    const item = await Blog.findById(req.params.id);
    if (!item) return res.status(404).json({ message: 'Blog not found' });
    return res.json({ item });
  } catch (err) {
    return res.status(400).json({ message: 'Invalid blog id' });
  }
});

// POST /api/blog (admin) – multipart: title, description, excerpt?, slug?, published?,
// featuredImage? (1 file), images? (0–15 gallery files)
router.post('/', adminAuth, blogUpload, async (req, res) => {
  const { featured, gallery: imageUrls } = uploadedUrls(req);
  const cleanup = () => deleteUrls([featured, ...imageUrls]);
  try {
    const { title, description, excerpt, slug } = req.body || {};
    if (!title || !String(title).trim()) {
      cleanup();
      return res.status(400).json({ message: 'title is required' });
    }
    if (!description || !String(description).trim()) {
      cleanup();
      return res.status(400).json({ message: 'description is required' });
    }

    const item = new Blog({
      title,
      description,
      excerpt: excerpt || '',
      published: parseBool(req.body.published, true),
      featuredImage: featured,
      images: imageUrls
    });
    await applySlug(item, slug);
    await item.save();

    return res.status(201).json({ item });
  } catch (err) {
    cleanup();
    return res.status(500).json({ message: 'Failed to create blog' });
  }
});

// PUT /api/blog/:id (admin) – multipart: title?, description?, excerpt?, slug?, published?,
// existingImages? (JSON array of gallery URLs to keep), images? (new gallery files),
// featuredImage? (new file, replaces the current one), removeFeaturedImage? ('true' to clear it)
router.put('/:id', adminAuth, blogUpload, async (req, res) => {
  const { featured: newFeatured, gallery: newUrls } = uploadedUrls(req);
  try {
    const item = await Blog.findById(req.params.id);
    if (!item) {
      deleteUrls([newFeatured, ...newUrls]);
      return res.status(404).json({ message: 'Blog not found' });
    }

    const { title, description, excerpt, slug } = req.body || {};
    if (title !== undefined && String(title).trim()) item.title = title;
    if (description !== undefined && String(description).trim()) item.description = description;
    if (excerpt !== undefined) item.excerpt = excerpt;
    if (req.body && req.body.published !== undefined) {
      item.published = parseBool(req.body.published, item.published);
    }
    await applySlug(item, slug);

    const prevUrls = itemImageUrls(item);

    let keepUrls = prevUrls;
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'existingImages')) {
      const raw = req.body.existingImages;
      if (raw != null && raw !== '') {
        try {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            const allowed = new Set(prevUrls);
            keepUrls = parsed.filter((u) => typeof u === 'string' && allowed.has(u));
          }
        } catch (_) {
          keepUrls = prevUrls;
        }
      } else {
        keepUrls = [];
      }
    }

    const nextUrls = [...keepUrls, ...newUrls];
    if (nextUrls.length > MAX_IMAGES) {
      deleteUrls([newFeatured, ...newUrls]);
      return res.status(400).json({ message: `Maximum ${MAX_IMAGES} images per blog` });
    }

    const nextSet = new Set(nextUrls);
    for (const url of prevUrls) {
      if (!nextSet.has(url)) tryDeleteFile(filePathFromPublicUrl(url));
    }

    const prevFeatured = item.featuredImage || '';
    if (newFeatured) {
      item.featuredImage = newFeatured;
    } else if (parseBool(req.body && req.body.removeFeaturedImage, false)) {
      item.featuredImage = '';
    }

    item.images = nextUrls;
    await item.save();
    if (prevFeatured && prevFeatured !== item.featuredImage) deleteUrls([prevFeatured]);
    return res.json({ item });
  } catch (err) {
    deleteUrls([newFeatured, ...newUrls]);
    return res.status(400).json({ message: 'Failed to update blog' });
  }
});

// DELETE /api/blog/:id (admin)
router.delete('/:id', adminAuth, async (req, res) => {
  try {
    const item = await Blog.findById(req.params.id);
    if (!item) return res.status(404).json({ message: 'Blog not found' });

    const urls = [item.featuredImage, ...itemImageUrls(item)];
    await Blog.deleteOne({ _id: item._id });
    for (const url of urls) tryDeleteFile(filePathFromPublicUrl(url));

    return res.json({ message: 'Blog deleted' });
  } catch (err) {
    return res.status(400).json({ message: 'Failed to delete blog' });
  }
});

module.exports = router;
