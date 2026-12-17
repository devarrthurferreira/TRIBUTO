import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { serveStatic } from '../src/api/static.mjs';
import { resourceAllowed } from '../web/resource-permissions.js';

test('Diretoria respeita a permissão de criação de dossiês', () => {
  const session = {
    user: { active: true, role: 'member', resourceGrants: {} },
    capabilities: { diretoria: { dossierRead: true, dossierCreate: true } },
    resourcePermissions: { dossiers: { read: true, create: true } }
  };
  assert.equal(resourceAllowed(session, 'dossiers', 'create', 'diretoria'), true);
  session.capabilities.diretoria.dossierCreate = false;
  assert.equal(resourceAllowed(session, 'dossiers', 'create', 'diretoria'), false);
  session.user.resourceGrants.dossiers = { create: false };
  session.resourcePermissions.dossiers.create = false;
  session.capabilities.diretoria.dossierCreate = true;
  assert.equal(resourceAllowed(session, 'dossiers', 'create', 'diretoria'), false);
});

test('associação Android é servida como JSON na raiz', async () => {
  const headers = {};
  let body;
  const res = {
    writeHead(status, values) { headers.status = status; Object.assign(headers, values); },
    end(data) { body = data; }
  };
  assert.equal(await serveStatic({ method: 'GET' }, res, '/.well-known/assetlinks.json'), true);
  assert.equal(headers.status, 200);
  assert.match(headers['content-type'], /^application\/json/);
  const [entry] = JSON.parse(body.toString());
  assert.equal(entry.target.package_name, 'br.com.maximumcontabil.tributo.diretoria');
  assert.match(entry.target.sha256_cert_fingerprints[0], /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  const manifest = await readFile(new URL('../android/diretoria/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /https:\/\/authentic-lightcyan-wallaby-50\.hostingersite\.com\/setor\/diretoria/);
});

test('download Android entrega um APK com nome de arquivo definido', async () => {
  const headers = {};
  let body;
  const res = {
    writeHead(status, values) { headers.status = status; Object.assign(headers, values); },
    end(data) { body = data; }
  };
  assert.equal(await serveStatic({ method: 'GET' }, res, '/setor/diretoria/aplicativo.apk'), true);
  assert.equal(headers.status, 200);
  assert.equal(headers['content-type'], 'application/vnd.android.package-archive');
  assert.match(headers['content-disposition'], /TRIBUTO-Diretoria\.apk/);
  assert.equal(body.subarray(0, 4).toString('hex'), '504b0304');
  assert.equal(headers['content-length'], body.length);
});
