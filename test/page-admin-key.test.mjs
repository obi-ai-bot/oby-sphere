// Where the Sphere's admin key is typed, and where it may go (#213). The console's Admin access…
// takes it once, to claim; `rep.mjs admin claim` and `--operator` read it from OBYSPHERE_ADMIN_KEY
// or a prompt. A field that takes it is one a browser won't offer to keep. `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tags, attr } from './accessibility-helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = ['index.html', 'sphere.html'].map((f) => [f, fs.readFileSync(path.join(ROOT, 'public', f), 'utf8')]);

describe("the admin key's field", () => {
  // #213: a password field is one browsers offer to save, whatever autocomplete="off" says, and a
  // saved admin key sits in the browser's password store (and its sync) for good
  test('every field that takes the admin key is one a browser offers neither to save nor to fill (autocomplete="one-time-code")', () => {
    const fields = PAGES.flatMap(([file, src]) => tags(src, ['input', 'textarea']).filter((t) => /admin[ -]?key/i.test(`${attr(t.tag, 'aria-label')} ${attr(t.tag, 'placeholder')} ${attr(t.tag, 'id')} ${attr(t.tag, 'name')}`)).map((t) => ({ file, tag: t.tag })));
    assert.ok(fields.some((f) => f.file === 'index.html' && attr(f.tag, 'id') === 'adm-key'), "the console's Admin access… field is found");
    for (const f of fields) assert.equal(attr(f.tag, 'autocomplete'), 'one-time-code', `${f.file}: ${f.tag}`);
  });
});
