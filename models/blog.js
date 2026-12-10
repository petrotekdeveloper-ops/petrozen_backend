const mongoose = require('mongoose');

function toSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const blogSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },
  slug: {
    type: String,
    trim: true,
    lowercase: true,
    index: { unique: true, sparse: true }
  },
  excerpt: {
    type: String,
    trim: true,
    default: ''
  },
  description: {
    type: String,
    required: true
  },
  // Main image: blog cards, top of the post and social share previews.
  featuredImage: {
    type: String,
    default: ''
  },
  // Gallery shown below the post.
  images: {
    type: [String],
    default: []
  },
  // Existing posts had no flag and were all public, so default to published.
  published: {
    type: Boolean,
    default: true,
    index: true
  },
  publishedAt: {
    type: Date
  }
}, { timestamps: true });

// Builds a slug from the title that no other post uses ("my-post", "my-post-2", ...).
blogSchema.statics.uniqueSlugFor = async function uniqueSlugFor(title, excludeId) {
  const base = toSlug(title) || 'post';
  let candidate = base;
  let n = 2;
  // eslint-disable-next-line no-await-in-loop
  while (await this.exists({ slug: candidate, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
};

blogSchema.pre('save', async function setDerivedFields() {
  // Only generate when missing: editing a title must not break links already shared.
  if (!this.slug) {
    this.slug = await this.constructor.uniqueSlugFor(this.title, this._id);
  }
  if (this.published && !this.publishedAt) {
    // A draft being published now gets today's date; older posts keep their creation date.
    const publishingNow = !this.isNew && this.isModified('published');
    this.publishedAt = publishingNow ? new Date() : (this.createdAt || new Date());
  }
});

const jsonTransform = (doc, ret) => {
  ret.images = Array.isArray(ret.images) ? ret.images.filter(Boolean) : [];
  if (ret.published === undefined) ret.published = true;
  return ret;
};

blogSchema.set('toJSON', { transform: jsonTransform });
blogSchema.set('toObject', { transform: jsonTransform });

const Blog = mongoose.model('Blog', blogSchema);

Blog.toSlug = toSlug;

module.exports = Blog;
