const path = require('path');
const { Worker } = require('worker_threads');
const supabase = require('../config/supabase');
const { parseCsv } = require('./catalogImportService');

const READ_TIMEOUT_MS = 60 * 1000;
const READ_MEMORY_MB = 512;
const MAX_CHUNKS = 5000; // about 2 MB of text

const badFile = (message) => Object.assign(new Error(message), { status: 400 });

/** Text of a PDF or DOCX, read in a separate thread (see documentWorker.js). */
const extractInWorker = (type, bytes) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'documentWorker.js'), {
      workerData: { type, bytes },
      resourceLimits: { maxOldGenerationSizeMb: READ_MEMORY_MB }
    });
    const timer = setTimeout(() => finish(badFile('This file takes too long to read. Save it again as a simpler PDF, or as text.')), READ_TIMEOUT_MS);
    const finish = (error, text) => {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error);
      else resolve(text);
    };
    const unreadable = () => finish(badFile('This file could not be read. Check that it opens on your computer and has no password.'));
    worker.once('message', ({ text, failed }) => (failed ? unreadable() : finish(null, text)));
    worker.once('error', unreadable);
  });

/**
 * Extract text from TXT
 */
const extractTextFromTXT = async (fileBuffer) => {
  try {
    return fileBuffer.toString('utf-8');
  } catch (error) {
    console.error('Error extracting text from TXT:', error);
    throw new Error('Failed to extract text from TXT');
  }
};

/**
 * Parse CSV and convert to text
 */
const extractTextFromCSV = (fileBuffer) => {
  const [headers, ...rows] = parseCsv(fileBuffer.toString('utf-8').replace(/^\uFEFF/, ''));
  if (!headers) return '';
  return [
    `Product Catalog\n${'='.repeat(50)}\n\nColumns: ${headers.join(', ')}\n`,
    ...rows.map((values, i) => [`\nProduct ${i + 1}:`, ...headers.map((h, at) => values[at] && `  ${h}: ${values[at]}`).filter(Boolean)].join('\n'))
  ].join('\n');
};

/**
 * Parse JSON and convert to intelligent chunks
 * Returns array of chunks instead of single text, so each item gets its own chunk
 */
const extractTextFromJSON = async (fileBuffer) => {
  try {
    const jsonData = JSON.parse(fileBuffer.toString('utf-8'));

    // Convert JSON object to readable text format
    const formatObject = (obj, indent = 0) => {
      let text = '';
      const indentStr = '  '.repeat(indent);

      if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
        for (const [key, value] of Object.entries(obj)) {
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            text += `${indentStr}${key}:\n${formatObject(value, indent + 1)}`;
          } else if (Array.isArray(value)) {
            text += `${indentStr}${key}:\n`;
            value.forEach((item, idx) => {
              if (typeof item === 'object') {
                text += `${indentStr}  Item ${idx + 1}:\n${formatObject(item, indent + 2)}`;
              } else {
                text += `${indentStr}  - ${item}\n`;
              }
            });
          } else {
            text += `${indentStr}${key}: ${value}\n`;
          }
        }
      }
      return text;
    };

    // Extract individual items as chunks for better semantic search
    const chunks = [];

    if (Array.isArray(jsonData)) {
      // Array of items (e.g., products) - create one chunk per item
      jsonData.forEach((item, idx) => {
        let itemText = `Item ${idx + 1}:\n`;
        itemText += formatObject(item, 1);
        chunks.push(itemText.trim());
      });
    } else if (typeof jsonData === 'object') {
      // Check if it's a products structure
      if (jsonData.products && Array.isArray(jsonData.products)) {
        jsonData.products.forEach((product, idx) => {
          let productText = `Product ${idx + 1}:\n`;
          productText += formatObject(product, 1);
          chunks.push(productText.trim());
        });
      } else if (jsonData.items && Array.isArray(jsonData.items)) {
        jsonData.items.forEach((item, idx) => {
          let itemText = `Item ${idx + 1}:\n`;
          itemText += formatObject(item, 1);
          chunks.push(itemText.trim());
        });
      } else {
        // General object - treat as single chunk
        chunks.push(formatObject(jsonData).trim());
      }
    } else {
      chunks.push(String(jsonData));
    }

    // Create full text from all chunks for processing
    const fullText = chunks.join('\n\n');

    return { text: fullText, chunks: chunks };
  } catch (error) {
    console.error('Error extracting text from JSON:', error);
    throw badFile('This is not a valid JSON file');
  }
};

/**
 * Clean and normalize text
 */
const cleanText = (text) => {
  if (!text) return '';
  
  return text
    .replace(/\s+/g, ' ') // Replace multiple spaces with single space
    .replace(/\n{3,}/g, '\n\n') // Replace multiple newlines with double newline
    .trim();
};

/**
 * Chunk text into smaller pieces with overlap
 */
const chunkText = (text, chunkSize = 500, overlap = 100) => {
  if (!text) return [];
  
  const words = text.split(/\s+/);
  const chunks = [];
  let currentChunk = [];
  let currentLength = 0;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const wordLength = word.length + 1; // +1 for space

    if (currentLength + wordLength > chunkSize && currentChunk.length > 0) {
      // Save current chunk
      chunks.push(currentChunk.join(' '));
      
      // Start new chunk with overlap
      const overlapWords = currentChunk.slice(-Math.floor(overlap / 10)); // Approximate overlap
      currentChunk = [...overlapWords, word];
      currentLength = overlapWords.join(' ').length + wordLength;
    } else {
      currentChunk.push(word);
      currentLength += wordLength;
    }
  }

  // Add remaining chunk
  if (currentChunk.length > 0) {
    chunks.push(currentChunk.join(' '));
  }

  return chunks.filter(chunk => chunk.trim().length > 0);
};

/**
 * Process uploaded file and extract text
 */
const processFile = async (fileBuffer, fileName, fileType) => {
  try {
    let text = '';
    let chunks = [];

    switch (fileType.toLowerCase()) {
      case 'pdf':
        text = await extractInWorker('pdf', fileBuffer);
        chunks = chunkText(text, 500, 100);
        break;
      case 'docx':
        text = await extractInWorker('docx', fileBuffer);
        chunks = chunkText(text, 500, 100);
        break;
      case 'txt':
      case 'text':
        text = await extractTextFromTXT(fileBuffer);
        chunks = chunkText(text, 500, 100);
        break;
      case 'csv':
        text = extractTextFromCSV(fileBuffer);
        chunks = chunkText(text, 500, 100);
        break;
      case 'json':
        // JSON gets intelligent item-based chunking
        const jsonResult = await extractTextFromJSON(fileBuffer);
        text = jsonResult.text;
        chunks = jsonResult.chunks;
        break;
      default:
        throw badFile('Upload a CSV, JSON, PDF, TXT or DOCX file');
    }

    // Clean text
    const cleanedText = cleanText(text);

    // For non-JSON files, apply word-based chunking if not already chunked
    if (chunks.length === 0) {
      chunks = chunkText(cleanedText, 500, 100);
    }

    if (!chunks.length) throw badFile('There is no text in this file. A scanned PDF only has pictures of text, which can\'t be read.');
    if (chunks.length > MAX_CHUNKS) {
      if (!['csv', 'json'].includes(fileType.toLowerCase())) throw badFile('This file has too much text. Split it into smaller files.');
      // A long product list: all of it still goes into the products table, which the bot takes orders from
      chunks = chunks.slice(0, MAX_CHUNKS);
    }

    return {
      text: cleanedText,
      chunks: chunks,
      chunkCount: chunks.length
    };
  } catch (error) {
    if (error.status !== 400) console.error('Error processing file:', error);
    throw error;
  }
};

/**
 * Save document to database
 */
const saveDocument = async (userUuid, fileName, fileType, fileSize, fileUrl = null) => {
  try {
    const { data, error } = await supabase
      .from('documents')
      .insert([
        {
          user_uuid: userUuid,
          file_name: fileName,
          file_type: fileType,
          file_size: fileSize,
          file_url: fileUrl,
          status: 'processing'
        }
      ])
      .select()
      .single();

    if (error) {
      console.error('Error saving document:', error);
      throw new Error(error.message || 'Failed to save document');
    }

    return data;
  } catch (error) {
    console.error('Error in saveDocument:', error);
    throw error;
  }
};

/**
 * Update document status
 */
const updateDocumentStatus = async (documentId, status) => {
  try {
    const { data, error } = await supabase
      .from('documents')
      .update({ status })
      .eq('id', documentId)
      .select()
      .single();

    if (error) {
      console.error('Error updating document status:', error);
      throw new Error(error.message || 'Failed to update document status');
    }

    return data;
  } catch (error) {
    console.error('Error in updateDocumentStatus:', error);
    throw error;
  }
};

module.exports = { processFile, saveDocument, updateDocumentStatus };
