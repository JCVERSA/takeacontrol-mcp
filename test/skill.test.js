import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const skillDir = path.join(root, 'skills', 'using-nebula-mcp');
const skillMd = path.join(skillDir, 'SKILL.md');

function frontmatterField(text, field) {
  const match = new RegExp(`^${field}:\\s*(.+)$`, 'm').exec(text);
  return match ? match[1].trim() : null;
}

function zipEntryNames(buffer) {
  // Parse les en-tetes centraux PK\x01\x02 : suffisant pour verifier la
  // structure (dossier du skill au premier niveau du zip).
  const names = [];
  let offset = 0;
  while (offset < buffer.length) {
    const at = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset);
    if (at < 0) break;
    const nameLength = buffer.readUInt16LE(at + 28);
    names.push(buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8'));
    offset = at + 46 + nameLength;
  }
  return names;
}

test('skill : frontmatter Agent Skill valide (nom = dossier, description courte)', async () => {
  const text = await fs.readFile(skillMd, 'utf8');
  assert.match(text, /^---\n/, 'SKILL.md doit commencer par le frontmatter YAML');
  const name = frontmatterField(text, 'name');
  const description = frontmatterField(text, 'description');
  assert.equal(name, 'using-nebula-mcp');
  assert.match(name, /^[a-z0-9-]{1,64}$/);
  assert.ok(description && description.length > 0 && description.length <= 1024, `description : ${description?.length} caracteres`);
  assert.doesNotMatch(description, /<[a-z][^>]*>/i, 'pas de balise XML dans la description');
});

test('skill : les references annoncees existent', async () => {
  const text = await fs.readFile(skillMd, 'utf8');
  for (const rel of ['references/tools.md', 'references/recipes.md']) {
    assert.ok(text.includes(rel), `SKILL.md doit pointer vers ${rel}`);
    await fs.stat(path.join(skillDir, rel));
  }
});

test('skill : chaque outil enregistre dans tools.js est documente dans references/tools.md', async () => {
  const toolsJs = await fs.readFile(path.join(root, 'src', 'tools.js'), 'utf8');
  const reference = await fs.readFile(path.join(skillDir, 'references', 'tools.md'), 'utf8');
  const names = [...toolsJs.matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(names.length >= 20, `inventaire tools.js suspect : ${names.length}`);
  for (const name of names) {
    assert.ok(reference.includes(`\`${name}\``), `outil ${name} absent de references/tools.md`);
  }
});

test('skill : le zip pret a uploader contient le dossier au premier niveau', async () => {
  const buffer = await fs.readFile(path.join(root, 'skills', 'using-nebula-mcp.zip'));
  const names = zipEntryNames(buffer);
  assert.ok(names.includes('using-nebula-mcp/SKILL.md'), names.join(', '));
  assert.ok(names.includes('using-nebula-mcp/references/tools.md'), names.join(', '));
  assert.ok(names.includes('using-nebula-mcp/references/recipes.md'), names.join(', '));
});
