/*
 * Koncertfigyelő smoke test
 * Használat futó szerver mellett: npm run smoke
 * Opcionális cím: BASE_URL=http://localhost:3000 npm run smoke
 */
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

async function check(name, fn) {
  try {
    await fn();
    console.log(`OK   ${name}`);
    return true;
  } catch (error) {
    console.error(`HIBA ${name}: ${error.message}`);
    return false;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const results = [];

  results.push(await check('A kezdőlap elérhető', async () => {
    const response = await fetch(`${BASE_URL}/`);
    assert(response.ok, `HTTP ${response.status}`);
    const html = await response.text();
    assert(html.toLowerCase().includes('koncert'), 'A válasz nem tartalmazza a Koncert szót');
  }));

  results.push(await check('A /api/concerts JSON választ ad', async () => {
    const response = await fetch(`${BASE_URL}/api/concerts`);
    assert(response.ok, `HTTP ${response.status}`);
    const data = await response.json();
    const concerts = Array.isArray(data) ? data : data.concerts;
    assert(Array.isArray(concerts), 'A válaszban nincs koncertlista');
    console.log(`     Koncertek száma: ${concerts.length}`);
    if (concerts.length > 0) {
      const first = concerts[0];
      assert(first && typeof first === 'object', 'Az első koncert nem objektum');
    }
  }));

  if (results.includes(false)) process.exit(1);
  console.log('Minden smoke test sikeres.');
}

main().catch((error) => {
  console.error(`HIBA ${error.message}`);
  console.error('Fut a szerver? Indítás: node server.js');
  process.exit(1);
});
