import fs from 'node:fs';
import { execSync } from 'node:child_process';
import https from 'node:https';

interface CompanyEntry {
  token: string;
  name?: string;
  url?: string;
}

async function fetchCsv(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => (data += chunk));
      res.on('end', () => resolve(data));
      res.on('error', reject);
    });
  });
}

export async function consolidateSeeds() {
  console.log('Consolidating seeds...');
  const ghMap = new Map<string, CompanyEntry>();
  const ashbyMap = new Map<string, CompanyEntry>();
  const leverMap = new Map<string, CompanyEntry>();

  const xlsxPath = 'C:\\\\Users\\\\yaswa\\\\Downloads\\\\greenhouse (1).xlsx';
  if (fs.existsSync(xlsxPath.replace(/\\\\/g, '\\'))) {
    try {
      const pythonScript = `
import zipfile, xml.etree.ElementTree as ET, json

xlsx_path = r'${xlsxPath.replace(/\\\\/g, '\\')}'
with zipfile.ZipFile(xlsx_path, 'r') as z:
    shared_strings = []
    if 'xl/sharedStrings.xml' in z.namelist():
        tree = ET.fromstring(z.read('xl/sharedStrings.xml'))
        for si in tree.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}si'):
            t = si.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')
            shared_strings.append(t.text if t is not None else '')

    stree = ET.fromstring(z.read('xl/worksheets/sheet1.xml'))
    rows = stree.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}sheetData/{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row')
    
    entries = []
    for row in rows[1:]:
        vals = []
        for cell in row.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c'):
            t = cell.get('t')
            v = cell.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v')
            if v is not None and v.text:
                if t == 's':
                    vals.append(shared_strings[int(v.text)])
                else:
                    vals.append(v.text)
            else:
                vals.append('')
        if len(vals) >= 2 and vals[1]:
            entries.append({'token': vals[1].strip(), 'url': vals[3] if len(vals) > 3 else ''})
    with open('scraper/greenhouse_temp.json', 'w') as f:
        json.dump(entries, f)
`;
      fs.writeFileSync('scraper/parse_xlsx.py', pythonScript);
      execSync('python scraper/parse_xlsx.py', { maxBuffer: 50 * 1024 * 1024 });
      if (fs.existsSync('scraper/greenhouse_temp.json')) {
        const entries: Array<{ token: string; url?: string }> = JSON.parse(
          fs.readFileSync('scraper/greenhouse_temp.json', 'utf8')
        );
        for (const e of entries) {
          const cleanToken = e.token.toLowerCase().trim();
          if (cleanToken && !cleanToken.includes(' ')) {
            ghMap.set(cleanToken, { token: cleanToken, url: e.url });
          }
        }
        fs.unlinkSync('scraper/greenhouse_temp.json');
        fs.unlinkSync('scraper/parse_xlsx.py');
        console.log(`Parsed ${ghMap.size} Greenhouse companies from Excel.`);
      }
    } catch (err) {
      console.error('Error parsing Excel:', err);
    }
  }

  try {
    const csvUrl = 'https://raw.githubusercontent.com/fyrosofttech/lastroundai-hiring-data/main/ats-directory/lastroundai-ats-company-directory-2026-08.csv';
    const csvData = await fetchCsv(csvUrl);
    const lines = csvData.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(',');
      if (parts.length >= 3) {
        const vendor = parts[0].replace(/"/g, '').trim().toLowerCase();
        const name = parts[1].replace(/"/g, '').trim();
        const slug = parts[2].replace(/"/g, '').trim().toLowerCase();
        if (vendor === 'greenhouse' && slug && !slug.includes(' ')) {
          if (!ghMap.has(slug)) {
            ghMap.set(slug, { token: slug, name });
          } else if (name && !ghMap.get(slug)!.name) {
            ghMap.get(slug)!.name = name;
          }
        } else if (vendor === 'ashby' && slug && !slug.includes(' ')) {
          ashbyMap.set(slug, { token: slug, name });
        } else if (vendor === 'lever' && slug && !slug.includes(' ')) {
          leverMap.set(slug, { token: slug, name });
        }
      }
    }
    console.log(`Aggregated ${ghMap.size} Greenhouse tokens, ${ashbyMap.size} Ashby tokens, ${leverMap.size} Lever tokens.`);
  } catch (err) {
    console.error('Error fetching CSV:', err);
  }

  fs.mkdirSync('scraper/greenhouse', { recursive: true });
  fs.mkdirSync('scraper/ashby', { recursive: true });
  fs.mkdirSync('scraper/lever', { recursive: true });

  fs.writeFileSync('scraper/greenhouse/greenhouse_companies.json', JSON.stringify(Array.from(ghMap.values()), null, 2));
  fs.writeFileSync('scraper/ashby/ashby_companies.json', JSON.stringify(Array.from(ashbyMap.values()), null, 2));
  fs.writeFileSync('scraper/lever/lever_companies.json', JSON.stringify(Array.from(leverMap.values()), null, 2));
  console.log('Saved seed files.');
}

consolidateSeeds();
