function inferMarkdownFilePath(request) {
  const prompt = String(request || '');
  if (!/\b(?:create|make|add|generate|write)\b/i.test(prompt)) return '';
  if (!/\b(?:md|markdown|document(?:ation)?|technical\s+document)\b/i.test(prompt)) return '';

  if (/\btechnical\b/i.test(prompt)) return 'TECHNICAL_DOCUMENTATION.md';
  if (/\breadme\b/i.test(prompt)) return 'README.md';
  return 'DOCUMENTATION.md';
}

function extractGeneratedMarkdown(request, answer) {
  const prompt = String(request || '');
  const text = String(answer || '').trim();
  if (!/\b(?:create|make|add|generate|write|update|edit|modify)\b/i.test(prompt)) return '';
  if (!/\b(?:md|markdown|document(?:ation)?|technical\s+document)\b/i.test(prompt)) return '';

  const markdownFence = /```(?:markdown|md)\s*\r?\n/i.exec(text);
  if (markdownFence) {
    const closingFence = text.lastIndexOf('```');
    if (closingFence > markdownFence.index + markdownFence[0].length) {
      return text.slice(markdownFence.index + markdownFence[0].length, closingFence).replace(/\r?\n$/, '');
    }
  }

  const headingStart = text.search(/^#{1,6}\s+\S/m);
  if (headingStart >= 0) return text.slice(headingStart).replace(/\s+$/, '');

  const blocks = [...text.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)```/g)]
    .map(match => match[1].replace(/\r?\n$/, ''));
  if (blocks.length) return blocks.sort((left, right) => right.length - left.length)[0];
  if (text.length >= 200 && !text.trimEnd().endsWith('?')) return text;
  return '';
}

module.exports = { inferMarkdownFilePath, extractGeneratedMarkdown };
