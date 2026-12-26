const supabase = require('../config/supabase');
const { cleanCategory } = require('./categoryService');

/**
 * Turns an uploaded JSON or CSV product catalog into rows of the products
 * table, so the bot can price orders from it. Items need a name and a price;
 * others are skipped. Existing products (same name, ignoring case) are
 * updated, new ones are added, and nothing is deleted.
 */

const FIELD_ALIASES = {
  name: ['name', 'product', 'product_name', 'productname', 'title', 'item', 'item_name'],
  price: ['price', 'unit_price', 'unitprice', 'cost', 'amount', 'mrp', 'sale_price'],
  description: ['description', 'details', 'desc', 'summary'],
  stock: ['quantity_in_stock', 'stock', 'stock_quantity', 'in_stock', 'inventory', 'qty', 'quantity'],
  currency: ['currency'],
  category: ['category', 'product_category', 'product_type', 'collection', 'department'],
  image: ['image_url', 'image', 'image_link', 'picture', 'photo', 'photo_url', 'img']
};

const PAGE = 1000;
const BATCH = 200;

const normaliseKey = (key) => String(key).trim().toLowerCase().replace(/[\s-]+/g, '_');

const pick = (record, field) => {
  for (const alias of FIELD_ALIASES[field]) {
    if (record[alias] !== undefined && record[alias] !== null && record[alias] !== '') return { key: alias, value: record[alias] };
  }
  return null;
};

/** "Rs. 1,250.50" -> 1250.5; returns NaN when there is no number. */
const parsePrice = (value) => {
  if (typeof value === 'number') return value;
  const cleaned = String(value).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return cleaned ? Number(cleaned[0]) : NaN;
};

/**
 * The rows of a CSV file, each a list of values. A value in quotes may hold commas, "" and
 * line breaks; a quote in the middle of one (5" pipe) is just a character. Empty lines are left out.
 */
const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let current = '';
  let inQuotes = false;
  const endValue = () => { row.push(current.trim()); current = ''; };
  const endRow = () => { endValue(); if (row.some(Boolean)) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char !== '"') current += char;
      else if (text[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = false;
    } else if (char === '"' && !current.trim()) { inQuotes = true; current = ''; }
    else if (char === ',') endValue();
    else if (char === '\n') endRow();
    else current += char;
  }
  // A quote that is never closed would swallow the rest of the file: then every line stands alone
  if (inQuotes && text.includes('\n')) return text.split('\n').flatMap(parseCsv);
  endRow();
  return rows;
};

/** Raw records (plain objects with normalised keys) from a JSON or CSV file. */
const parseRecords = (fileType, buffer) => {
  const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
  let rows = [];

  if (fileType === 'json') {
    const json = JSON.parse(text);
    rows = Array.isArray(json) ? json : Array.isArray(json?.products) ? json.products : Array.isArray(json?.items) ? json.items : [];
  } else if (fileType === 'csv') {
    const [headers = [], ...lines] = parseCsv(text);
    rows = lines.map((values) => Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ''])));
  }

  return rows
    .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
    .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [normaliseKey(k), v])));
};

/** Product fields from one record, or null when it has no usable name or price. */
const toProduct = (record, sourceFile) => {
  const name = pick(record, 'name');
  const price = pick(record, 'price');
  if (!name || !price) return null;
  const priceValue = parsePrice(price.value);
  if (!Number.isFinite(priceValue) || priceValue < 0) return null;

  const description = pick(record, 'description');
  const stock = pick(record, 'stock');
  const currency = pick(record, 'currency');
  const category = pick(record, 'category');
  const categoryName = category ? cleanCategory(String(category.value)) : '';
  const image = pick(record, 'image');
  const imageUrl = image && /^https?:\/\/\S+$/i.test(String(image.value).trim()) ? String(image.value).trim() : null;
  const stockValue = stock ? parseInt(String(stock.value).replace(/,/g, ''), 10) : NaN;

  const used = new Set([name, price, description, stock, currency, categoryName && category, imageUrl && image].filter(Boolean).map((f) => f.key));
  const extra = Object.fromEntries(Object.entries(record).filter(([k]) => !used.has(k)));

  return {
    name: String(name.value).trim().slice(0, 300),
    price: Math.round(priceValue * 100) / 100,
    description: description ? String(description.value).trim() : null,
    // Only when given, so a re-import without stock or pictures keeps what is already saved
    ...(Number.isFinite(stockValue) && stockValue >= 0 ? { stock_quantity: stockValue } : {}),
    ...(imageUrl ? { image_url: imageUrl } : {}),
    metadata: { ...extra, ...(currency ? { currency: String(currency.value).trim() } : {}), ...(categoryName ? { category: categoryName } : {}), source_file: sourceFile }
  };
};

/** Every product the brand has. Supabase returns 1,000 rows at most, so it is read in pages. */
const loadExisting = async (tenant) => {
  const all = [];
  for (;;) {
    const { data, error } = await supabase
      .from('products')
      .select('*')
      .eq('user_uuid', tenant)
      .order('id', { ascending: true })
      .range(all.length, all.length + PAGE - 1);
    if (error) throw new Error(error.message || 'Failed to load products');
    all.push(...data);
    if (data.length < PAGE) return all;
  }
};

/** Write rows in batches. If a batch fails, its rows go one by one so a bad one doesn't stop the rest. */
const writeRows = async (rows, write) => {
  let written = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const { error } = await write(batch);
    if (!error) { written += batch.length; continue; }
    for (const row of batch) {
      const { error: rowError } = await write([row]);
      if (rowError) console.warn(`Product not saved: ${rowError.message}`);
      else written++;
    }
  }
  return written;
};

/**
 * Add new products and update the ones with the same name (ignoring case).
 * Nothing is deleted, and what the list doesn't mention stays as it was. `adjust(row, existing, index)` may change a row first.
 * Returns { imported, updated, skipped }.
 */
const saveProducts = async (tenant, products, adjust = (row) => row) => {
  const byName = new Map((await loadExisting(tenant)).map((p) => [p.name.trim().toLowerCase(), p]));
  // The last one wins when a list has the same name twice
  const rows = new Map();
  products.forEach((product, index) => {
    const existing = byName.get(product.name.toLowerCase());
    const row = adjust(product, existing, index);
    rows.set(product.name.toLowerCase(), {
      ...row,
      description: row.description || existing?.description || null,
      stock_quantity: row.stock_quantity ?? existing?.stock_quantity ?? 0,
      image_url: row.image_url || existing?.image_url || null,
      metadata: { ...existing?.metadata, ...row.metadata },
      user_uuid: tenant,
      ...(existing ? { id: existing.id, updated_at: new Date().toISOString() } : {})
    });
  });

  const all = [...rows.values()];
  // Products that come from Shopify are changed there, so those count as skipped
  const linked = new Set([...byName.values()].filter((p) => p.shopify_variant_id).map((p) => p.id));
  const updated = await writeRows(all.filter((r) => r.id && !linked.has(r.id)), (batch) => supabase.from('products').upsert(batch, { onConflict: 'id' }));
  const imported = await writeRows(all.filter((r) => !r.id), (batch) => supabase.from('products').insert(batch));
  return { imported, updated, skipped: all.length - imported - updated };
};

/**
 * Import products from an uploaded catalog file.
 * Returns { imported, updated, skipped } (all zero for non-catalog files).
 */
const importFromFile = async (tenant, fileType, buffer, fileName) => {
  const summary = { imported: 0, updated: 0, skipped: 0 };
  if (!['json', 'csv'].includes(fileType)) return summary;

  let records;
  try {
    records = parseRecords(fileType, buffer);
  } catch (error) {
    console.warn(`Catalog import skipped for ${fileName}: ${error.message}`);
    return summary;
  }

  const products = [];
  for (const record of records) {
    const product = toProduct(record, fileName);
    if (product) products.push(product);
    else summary.skipped++;
  }
  if (!products.length) return summary;

  const saved = await saveProducts(tenant, products);
  summary.imported = saved.imported;
  summary.updated = saved.updated;
  summary.skipped += saved.skipped;
  console.log(`📦 Catalog ${fileName} for ${tenant}: ${summary.imported} added, ${summary.updated} updated, ${summary.skipped} skipped`);
  return summary;
};

module.exports = { importFromFile, saveProducts, parseRecords, parseCsv, toProduct, parsePrice };
