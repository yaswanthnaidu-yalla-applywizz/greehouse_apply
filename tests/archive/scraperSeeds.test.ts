import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

describe('Scraper Seed Registries', () => {
  it('loads valid greenhouse, ashby, and lever company registries', () => {
    const ghPath = path.resolve('scraper/greenhouse/greenhouse_companies.json');
    const ashbyPath = path.resolve('scraper/ashby/ashby_companies.json');
    const leverPath = path.resolve('scraper/lever/lever_companies.json');

    assert.ok(fs.existsSync(ghPath), 'Greenhouse companies file must exist');
    assert.ok(fs.existsSync(ashbyPath), 'Ashby companies file must exist');
    assert.ok(fs.existsSync(leverPath), 'Lever companies file must exist');

    const gh = JSON.parse(fs.readFileSync(ghPath, 'utf8'));
    const ashby = JSON.parse(fs.readFileSync(ashbyPath, 'utf8'));
    const lever = JSON.parse(fs.readFileSync(leverPath, 'utf8'));

    assert.ok(Array.isArray(gh) && gh.length > 5000, 'Greenhouse registry must contain >5000 entries');
    assert.ok(Array.isArray(ashby) && ashby.length > 2000, 'Ashby registry must contain >2000 entries');
    assert.ok(Array.isArray(lever) && lever.length > 2000, 'Lever registry must contain >2000 entries');
    assert.ok(gh[0].token, 'Greenhouse entry must have token');
    assert.ok(ashby[0].token, 'Ashby entry must have token');
    assert.ok(lever[0].token, 'Lever entry must have token');
  });
});
