import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const sha256 = (input) => createHash('sha256').update(input).digest('hex');
const imageExtension = /\.(?:png|jpe?g|webp|avif)$/i;

async function markdownFiles(dir) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || ['claude.md', '入库格式.md', '写稿任务'].includes(entry.name.toLowerCase())) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await markdownFiles(file));
    else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(file);
  }
  return files;
}

// Keep the original line endings in the block, including blank lines between shots.
function scanMarkdown(text, file) {
  const headings = [];
  const blocks = [];
  let openFence;
  let lineNumber = 0;
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    const line = match[1];
    lineNumber++;
    const marker = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (openFence) {
      if (marker && marker[1][0] === openFence.marker[0] && marker[1].length >= openFence.marker.length && !marker[2].trim()) {
        blocks.push({ index: openFence.index, line: openFence.line, prompt: text.slice(openFence.start, match.index).replace(/(?:\r\n|\r|\n)$/, '') });
        openFence = undefined;
      }
      continue;
    }
    if (marker) {
      openFence = { marker: marker[1], start: match.index + match[0].length, index: match.index, line: lineNumber + 1 };
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) headings.push({ depth: heading[1].length, title: heading[2], index: match.index, line: lineNumber });
  }
  if (openFence) throw new Error(`${file}:${openFence.line} 提示词代码块未闭合`);
  return { headings, blocks };
}

function referenceMap(text, file) {
  const mappings = new Map();
  const add = (number, filename) => {
    if (!imageExtension.test(filename)) throw new Error(`${file} 参考图格式不支持：${filename}`);
    const target = path.resolve(path.dirname(file), filename);
    if (mappings.has(number) && mappings.get(number) !== target) throw new Error(`${file} 有多个 @Image${number} 对应文件`);
    mappings.set(number, target);
  };
  for (const match of text.matchAll(/@Image(\d+)\s*(?:=|[:：]|对应)\s*`([^`\r\n]+)`/gi)) add(Number(match[1]), match[2]);

  const directories = [...new Set(Array.from(text.matchAll(/`([^`\r\n]+[\\/])`/g), match => match[1]))];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const columns = line.slice(1).split('|').map(value => value.trim());
    const slot = columns.find(value => /^(?:用|使用)\s*[（(]\s*@Image\d+\s*[）)]$/i.test(value));
    if (!slot) continue;
    const filenames = columns.map(value => value.replace(/^`(.*)`$/, '$1')).filter(value => imageExtension.test(value));
    if (filenames.length !== 1 || directories.length > 1) throw new Error(`${file} 参考图表中的图片路径有歧义：${line}`);
    const target = filenames[0];
    add(Number(slot.match(/\d+/)[0]), path.dirname(target) === '.' ? path.join(directories[0] || '', target) : target);
  }
  return mappings;
}

function metadata(text, name) {
  return text.match(new RegExp(`^-\\s*${name}\\s*[:：]\\s*(.+)$`, 'm'))?.[1].trim() ?? null;
}

export async function sourceScripts(root, file, imageHashes = new Map(), bytes) {
  bytes ??= await readFile(file);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!/^#{2,3}\s+(?:脚本\s*\d+|提示词(?:[（(]|\s*$))/m.test(text)) {
    if (/脚本|提示词/.test(path.basename(file))) throw new Error(`${file} 缺少可识别的脚本或提示词章节`);
    return [];
  }
  const { headings, blocks } = scanMarkdown(text, file);
  const sections = headings.flatMap(heading => {
    const numbered = /^脚本\s*(\d+)\s*[｜|:：、.\-]\s*(.+)$/.exec(heading.title);
    if (numbered) return [{ ...heading, number: Number(numbered[1]), label: numbered[2] }];
    if (/^提示词(?:[（(]直接复制[）)])?$/.test(heading.title)) return [{ ...heading, number: null, label: headings.find(h => h.depth === 1)?.title || heading.title }];
    return [];
  });
  if (!sections.length) throw new Error(`${file} 缺少可识别的脚本标题`);
  const header = text.slice(0, sections[0].index);
  const relativeFile = path.relative(root, file).split(path.sep).join('/');
  const sourceSha256 = sha256(bytes);
  const seen = new Set();
  const result = [];
  for (const section of sections) {
    if (seen.has(section.number)) throw new Error(`${file}:${section.line} 脚本章节编号重复`);
    seen.add(section.number);
    const end = headings.find(heading => heading.index > section.index && heading.depth <= section.depth)?.index ?? text.length;
    const candidates = blocks.filter(block => block.index > section.index && block.index < end);
    if (candidates.length !== 1 || !candidates[0].prompt.trim()) throw new Error(`${file}:${section.line} 每个脚本需要唯一完整的提示词代码块`);
    const { prompt, line } = candidates[0];
    const mappings = referenceMap(header + '\n' + text.slice(section.index, candidates[0].index), file);
    const slots = [...new Set(Array.from(prompt.matchAll(/@Image(\d+)\b/gi), match => Number(match[1])))].sort((a, b) => a - b);
    const refs = [];
    const referenceSha256 = [];
    for (const [index, slot] of slots.entries()) {
      if (slot !== index + 1 || !mappings.has(slot)) throw new Error(`${file}:${line} 参考图序号不连续或未指定 @Image${slot} 对应的图片`);
      const target = await realpath(mappings.get(slot));
      const relative = path.relative(root, target);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${file}:${line} 参考图超出提示词库：${target}`);
      if (!imageHashes.has(target)) {
        if (!(await stat(target)).isFile()) throw new Error(`${target} 不是参考图文件`);
        imageHashes.set(target, sha256(await readFile(target)));
      }
      refs.push(target);
      referenceSha256.push(imageHashes.get(target));
    }
    const declaredDuration = section.label.match(/[（(]\s*(\d+)\s*(?:s|秒)\s*[）)]$/i)?.[1];
    const promptDuration = prompt.match(/^.*?\b(\d+)\s*seconds?\b/i)?.[1];
    if (declaredDuration && promptDuration && Number(declaredDuration) !== Number(promptDuration)) throw new Error(`${file}:${line} 标题和正文的时长不同`);
    const duration = declaredDuration || promptDuration || metadata(header, '规格')?.match(/(\d+)\s*秒/)?.[1];
    const title = section.label.replace(/[（(]\s*\d+\s*(?:s|秒)\s*[）)]$/i, '').trim();
    const idHash = sha256(`${relativeFile}\0${section.number ?? 'single'}`).slice(0, 10);
    result.push({
      id: `S${section.number ?? '0'}-${idHash}`, title, number: section.number, section: section.title,
      sourceFile: file, sourceLine: section.line, promptLine: line, sourceSha256, prompt, promptSha256: sha256(prompt),
      refs, referenceSha256, placeholders: [...new Set(prompt.match(/\[[^\]\r\n]+\]/g) || [])],
      model: metadata(header, '模型')?.split(/[，,]/)[0].trim() ?? null,
      product: metadata(header, '产品'), platform: metadata(header, '平台'),
      market: metadata(header, '市场'), writingSource: metadata(header, '写稿来源'),
      aspectRatio: prompt.match(/\b(\d+\s*:\s*\d+)\b/)?.[1].replace(/\s/g, '') ?? null,
      durationSeconds: duration ? Number(duration) : null,
    });
  }
  return result;
}

export async function listScripts(sourceDir) {
  const root = await realpath(sourceDir);
  const imageHashes = new Map();
  const scripts = [];
  for (const file of await markdownFiles(root)) scripts.push(...await sourceScripts(root, file, imageHashes));
  return scripts.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || a.sourceFile.localeCompare(b.sourceFile));
}
