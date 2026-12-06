const assert = require('node:assert/strict');
const test = require('node:test');
const { inferMarkdownFilePath, extractGeneratedMarkdown } = require('../file-generation');

test('chooses a stable filename for markdown technical documents without a requested filename', () => {
  assert.equal(inferMarkdownFilePath('Create a new md file with technical documentation for this project'), 'TECHNICAL_DOCUMENTATION.md');
  assert.equal(inferMarkdownFilePath('Write documentation as a Markdown file'), 'DOCUMENTATION.md');
  assert.equal(inferMarkdownFilePath('Create a README.md'), 'README.md');
  assert.equal(inferMarkdownFilePath('Explain how this works'), '');
});

test('extracts a complete fenced Markdown document including nested code fences', () => {
  const answer = [
    'Here is the requested file:',
    '```markdown',
    '# Project guide',
    '',
    '```js',
    'console.log("example");',
    '```',
    'End of document.',
    '```'
  ].join('\n');

  assert.equal(extractGeneratedMarkdown('Create a Markdown file', answer), [
    '# Project guide',
    '',
    '```js',
    'console.log("example");',
    '```',
    'End of document.'
  ].join('\n'));
});

test('recovers raw Markdown answers when the model did not use a fenced block', () => {
  const answer = 'Here is the document.\n\n# Architecture\n\n- Web layer\n- Data layer';
  assert.equal(extractGeneratedMarkdown('Write a technical document', answer), '# Architecture\n\n- Web layer\n- Data layer');
  assert.equal(extractGeneratedMarkdown('What is the architecture?', answer), '');
});

test('uses a long plain-text document answer as file content when headings are absent', () => {
  const answer = 'Project overview. '.repeat(20);
  assert.equal(extractGeneratedMarkdown('Create a documentation file', answer), answer.trimEnd());
});
