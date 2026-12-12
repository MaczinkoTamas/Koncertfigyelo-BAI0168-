# Koncertfigyelő

Magyarországi koncerteket gyűjtő és kereshetővé tevő webalkalmazás prototípus, BAI0168 projektmunka.

## Futtatás

Node.js 18 vagy újabb szükséges, külső csomag nem kell.

```bash
node server.js
```

Ezután megnyitható: http://localhost:3000

A szerver natív Node.js HTTP szerver, nem Express. A koncertadatokat külső forrásokból, JSON-LD adatok alapján gyűjti, 30 percenként frissíti, és a `concerts-cache.json` fájlba cache-eli. A felület a `/api/concerts` végponton kapja meg a listát.

## Fájlok

- `server.js` — adatgyűjtés, cache és API
- `index.html` — böngészős felület, benne a CSS és a JavaScript
- `concerts-cache.json` — utolsó sikeres gyűjtés adatai, tartalék forráskieséskor
- `tests/smoke-test.js` — gyors ellenőrzés futó szerver mellett

## Gyors ellenőrzés

A szerver futása mellett, másik terminálban:

```bash
npm run smoke
```

## Korlátok

- Nincs adatbázis, a koncertadatok cache-fájlban vannak.
- A fiókok és kedvencek LocalStorage-ban tárolódnak, eszközhöz kötöttek, éles autentikáció nincs.
- A kulcsszavas keresés előadóra, helyszínre és városra keres, koncertcímre nem.
- A „Hamarosan” lista csak a bejelentkezett felhasználó 48 órán belül kezdődő kedvenc koncertjeit mutatja.
- Éles üzembe helyezés, CI/CD és monitorozás nincs, ezek tervezett irányok.
