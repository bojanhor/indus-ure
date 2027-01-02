# INDUS URE na Ubuntu strežniku

Ta dokument opisuje prvo namestitev. Za redne objave, LAN prijavo, ločitev
od aplikacije Fakture in obnovo velja [OPERATIONS.md](OPERATIONS.md).
Obstoječe produkcije ne postavljaj na novo po spodnjih začetnih korakih.

Produkcijska pot:

```text
internet -> router TCP 80/443 -> Nginx -> 127.0.0.1:8123 (Node) -> 127.0.0.1:5432 (PostgreSQL)
                                      \-> /var/lib/indus-ure/media (priloge)
```

Node port `8123` in PostgreSQL port `5432` ne odpiraj v routerju ali UFW.
Samo TCP 80 in 443 sta javna; 8081 je po potrebi samo LAN diagnostični port.

## 0. Pred preklopom

1. Začasno ustavi vnos novih podatkov za čas preklopa.
2. Za neodvisen lokalni posnetek baze uporabi spodnji ukaz. Namesti ga iz
   preverjene izdaje (tudi na starem strežniku pred prvim preklopom).
   Obstoječim mapam ne spreminjaj lastnika ali dovoljenj. Pri novi namestitvi
   po potrebi ustvari najprej manjkajoče mape iz naslednje točke.

```bash
sudo install -o root -g root -m 0755 deploy/indus-ure-local-dump /usr/local/sbin/indus-ure-local-dump
sudo -u postgres /usr/local/sbin/indus-ure-local-dump
```

Ukaz uporablja lokalni PostgreSQL na 5432, brez prenosa. Pred objavo preizkusi
obnovo v začasnem PostgreSQL 18 samo prek zasebne vtičnice in obdrži zadnjih
7 tako preverjenih ročnih kopij. Ne ureja starih ročnih izvozov. Vrne pot
do novega `database.dump` v zasebni podmapi `manual/` (0700); dump in njegova
kontrolna datoteka sta 0600. Ob napaki ne uporabljaj delnega posnetka. To je
celotna občutljiva baza, brez prilog in kode. Ne pošiljaj je na Drive. Ne
preusmerjaj izpisa `sudo -u postgres pg_dump` iz navadne lupine: takrat
datoteko s svojimi pravicami ustvari klicatelj.

Za obnovo tudi iz starih paketov ne uporabi starega navodila za 0644. V
zasebni mapi (0700, `umask 077`) ohrani dump in SQL na 0600. Datoteki naj
odpre lastnik prek preusmeritve `<` v `pg_restore` in `psql -X`. Samo za
paket recovery uvozi še pripadajoči `sanitized-state.sql` iz istega paketa.

## 1. Sistemske zahteve in uporabnik

```bash
sudo apt update
sudo apt install -y git nginx postgresql postgresql-contrib tar certbot python3-certbot-nginx libvips-tools libheif-examples
sudo useradd --system --home /var/lib/indus-ure --create-home --shell /usr/sbin/nologin indus-ure || true
sudo install -d -o indus-ure -g indus-ure -m 0700 /var/lib/indus-ure/media
sudo test -d /var/backups/indus-ure || sudo install -d -o root -g root -m 0711 /var/backups/indus-ure
sudo test -d /var/backups/indus-ure/manual || sudo install -d -o postgres -g postgres -m 0700 /var/backups/indus-ure/manual
sudo test -d /var/backups/indus-ure/offsite || sudo install -d -o indus-ure -g indus-ure -m 0700 /var/backups/indus-ure/offsite
sudo install -d -o root -g root -m 0755 /opt/indus-ure/releases
```

Node.js 20 LTS ali novejši mora biti že nameščen. `libvips-tools` in
`libheif-examples` sta obvezna za strežniško obdelavo vseh običajnih slik,
vključno z HEIC/HEIF: aplikacija shrani optimizirano JPEG različico ter ločen
thumbnail za hiter prikaz.

## 2. PostgreSQL

```bash
sudo -u postgres createuser --pwprompt indus_ure
sudo -u postgres createdb --owner=indus_ure indus_ure
```

PostgreSQL ostane vezan na localhost. Geslo URL-kodiraj v `DATABASE_URL`; ne
zapisuj ga v Git, terminal history ali chat.

## 3. Koda in okolje

Repozitorij je `https://github.com/bojanhor/indus-ure.git`. Redne izdaje
objavljaj iz čistega repozitorija z `scripts/deploy.ps1`: priprava kandidata,
obvezni PostgreSQL QA/restore prehod, sveža recovery kopija, preklop in health
preizkus. Strežniški `deploy-indus-ure` zavrne nepreverjeno vsebino.

Za prvo namestitev najprej pripravi kodo in konfiguracijo; začetno izdajo
aktiviraj šele po preverjanju na izolirani bazi. Datoteke iz `deploy/` v
nadaljevanju so relativne na preverjeno izdajo. Okoljsko datoteko ustvari
iz njene `.env.example`, ne prepisuj obstoječih produkcijskih skrivnosti.

```bash
sudo install -o root -g root -m 0600 .env.example /etc/indus-ure.env
sudoedit /etc/indus-ure.env
```

Obvezni deli `/etc/indus-ure.env`:

```env
NODE_ENV=production
HOST=127.0.0.1
PORT=8123
PUBLIC_BASE_URL=https://ure.indus.si
MEDIA_DIR=/var/lib/indus-ure/media
DATABASE_URL=postgresql://indus_ure:URL_KODIRANO_GESLO@127.0.0.1:5432/indus_ure

GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://ure.indus.si/api/google/callback
MAX_VIDEO_BYTES=209715200
GOOGLE_DRIVE_BACKUP_PARENT_FOLDER_ID=1_z_1I_wX8-VR0K9rXj7BHRFwc--00Ul5
GOOGLE_DRIVE_OWNER_EMAIL=bojan@indus.si

BACKUP_DIR=/var/backups/indus-ure/offsite
```

Google OAuth client potrebuje redirect URL natanko
`https://ure.indus.si/api/google/callback`. Drive omogoča recovery kopije,
Gmail pa poročila in osnutke obračunov. Obstoječa povezava računa še vedno
preverja nastavitev `GOOGLE_DRIVE_TASKS_FOLDER_ID`; to ne vklopi ustvarjanja
Google Dokumentov ali Preglednic. Ure sprejmejo samo zunanje povezave.
Slike, PDF-ji in videi ostanejo zasebni v `MEDIA_DIR`.

Pri pripenjanju povezave Ure ne ustvarijo datoteke in ne berejo ali spreminjajo
pravic v Drivu. Stari `POST /api/todos/drive-files` po prijavi vrne HTTP 410.
Povezave so lahko tudi v PDF-ju za stranko. Ogled in urejanje določa Drive,
vključno s pravicami, podedovanimi od map. Za zaseben ogled preveri dostop
do izvirnika in nadrejenih map v Drivu. Prijava v Ure ne spremeni javne
povezave v zasebno in prejemniku sama po sebi ne dodeli dostopa.

V vmesniku Ur se pripet Dokument ali Preglednica odpre v novem zavihku samo
pri veljavni seji aktivnega uporabnika, ki se je v Ure prijavil z Googlom.
Strežnik ob prijavi preveri `verified_email` iz Google OAuth in ob branju
seje preveri še ujemanje uporabnika in e-naslova. Vmesnik dobi le oznako
`googleSignedIn`. LAN, podporna in testna prijava, delo brez povezave ter
stare seje brez oznake ob kliku prikažejo navodilo za prijavo z Googlom.
Stare seje ostanejo veljavne za ostalo delo. Uporabnik naj najprej shrani
spremembe ter se odjavi in znova prijavi z Googlom. To je obvestilo v
vmesniku, ne omejitev neposrednega URL-ja ali povezav v izvoženem PDF-ju.

Servisna LAN prijava ne zahteva Google preusmeritve; omogočanje in omejitve
so v OPERATIONS.md. Javna prijava z geslom ostaja izključena.

Google Sheets in Google Calendar spremenljivk **ne dodajaj**. ICS povezava je
samo bralni izvoz.

## 4. Zgodovinski korak: odstranjevanje starih aplikacijskih Google koledarjev

To ni del redne objave. Izvede se le za prehod s stare Calendar različice
in z ločenim izrecnim dovoljenjem za brisanje. Skripta nikoli ne našteva ali briše osebnih
koledarjev: obravnava samo koledarje, ki so v stari bazi izrecno označeni kot
ustvarjeni z INDUS URE, nato preveri še ime in opis.

```bash
sudo systemd-run --wait --collect --pipe \
  -p User=indus-ure -p Group=indus-ure -p EnvironmentFile=/etc/indus-ure.env \
  /usr/bin/node /opt/indus-ure/current/scripts/delete-legacy-google-calendars.js
```

Preveri izpis `wouldDelete`. Če vsebuje izključno dummy aplikacijske koledarje,
izvedi dejanski korak:

```bash
sudo systemd-run --wait --collect --pipe \
  -p User=indus-ure -p Group=indus-ure -p EnvironmentFile=/etc/indus-ure.env \
  /usr/bin/node /opt/indus-ure/current/scripts/delete-legacy-google-calendars.js --confirm
```

Tako systemd prebere root-only okoljsko datoteko in jo poda samo procesu pod
uporabnikom `indus-ure`; skrivnosti se ne razkrivajo v ukazni vrstici.

## 5. Relacijska migracija in systemd

Ob prvem zagonu nova aplikacija samodejno prenese obstoječo vrstico
`app_state/main` v relacijske tabele in jo pusti nedotaknjeno kot povratno
referenco. Priloge se iz Base64 preselijo v `/var/lib/indus-ure/media`.
Kasnejša normalizacija se izvede pred odprtjem HTTP strežnika z revision/CAS
zaščito. Branje podatkov je brez zapisovanja. Zunanje skripte morajo uporabljati
trenutni PostgresStore in svež `load()`; zastareli posnetki se zavrnejo.

```bash
sudo install -o root -g root -m 0644 deploy/indus-ure.service /etc/systemd/system/indus-ure.service
sudo systemctl daemon-reload
sudo systemctl enable --now indus-ure.service
sudo systemctl status indus-ure.service --no-pager
curl --fail http://127.0.0.1:8123/api/health
```

Preveri migracijo brez poseganja v podatke:

```bash
sudo -u postgres psql indus_ure -c "select key, data from indus_meta where key = 'storage_version';"
sudo -u postgres psql indus_ure -c "select count(*) as clients from indus_clients; select count(*) as tasks from indus_tasks; select count(*) as attachments from indus_attachments;"
```

## 6. Nginx, HTTPS in firewall

Za prvo izdajo certifikata najprej uporabi bootstrap konfiguracijo, nato
končno HTTPS konfiguracijo. HTML gre skozi Node, zato se nonce za CSP ustvari
za vsako stran; slike in ikone ostanejo statične.

```bash
sudo install -o root -g root -m 0644 deploy/nginx-indus-ure-bootstrap.conf /etc/nginx/conf.d/indus-ure.conf
sudo nginx -t && sudo systemctl reload nginx
sudo ufw allow 80/tcp comment 'INDUS URE HTTP redirect'
sudo ufw allow 443/tcp comment 'INDUS URE HTTPS'
sudo ufw allow from 192.168.50.0/24 to any port 8081 proto tcp comment 'INDUS URE LAN'
sudo certbot certonly --nginx --non-interactive --agree-tos --no-eff-email --email bojan@indus.si -d ure.indus.si
sudo install -o root -g root -m 0644 deploy/nginx-indus-ure.conf /etc/nginx/conf.d/indus-ure.conf
sudo nginx -t && sudo systemctl reload nginx
curl --fail https://ure.indus.si/api/health
curl -I https://ure.indus.si/
sudo certbot renew --dry-run --no-random-sleep-on-renew
```

Router:

```text
TCP 80  -> 192.168.50.242:80
TCP 443 -> 192.168.50.242:443
```

## 7. Drive in varnostne kopije

Po prvem uspešnem Google loginu se Bojan v aplikaciji v meniju poveže z Google
Drive. To ponovno potrdi ožje dovoljenje `drive.file`; Calendar in Sheets
nista zahtevana.

Nato namesti nočni recovery backup. Ročni zagon iste storitve s
`systemctl start` prav tako vključuje prenos na Drive in politiko hrambe.
Za izključno lokalni posnetek baze glej točko 0.

```bash
sudo install -o root -g root -m 0755 deploy/indus-ure-backup /usr/local/sbin/indus-ure-backup
sudo install -o root -g root -m 0755 deploy/indus-ure-local-dump /usr/local/sbin/indus-ure-local-dump
sudo install -o root -g root -m 0644 deploy/indus-ure-backup.service /etc/systemd/system/indus-ure-backup.service
sudo install -o root -g root -m 0644 deploy/indus-ure-backup.timer /etc/systemd/system/indus-ure-backup.timer
sudo systemctl daemon-reload
sudo systemctl enable --now indus-ure-backup.timer
sudo systemctl start indus-ure-backup.service
sudo systemctl status indus-ure-backup.service --no-pager
```

Nočni backup naredi obnovljiv paket PostgreSQL baze, prilog in kode aplikacije. Pred nalaganjem preveri vsebino arhiva; po nalaganju Google Drive ponovno preveri velikost in MD5 ter sveže prebere metapodatke. Ob neuspehu se takoj ustvari sistemsko opozorilo v aplikaciji in po SMTP, če je nastavljen.

Paket ne vsebuje OAuth žetona, aktivnih sej, hashov gesel, ICS povezav ali /etc/indus-ure.env. V isti Drive mapi je vedno datoteka `RESTORE-INDUS-URE.txt` s hitrim postopkom za IT obnovo. Ob obnovi se okoljske skrivnosti vnesejo iz ločenega varnega zapisa in Google Drive se ponovno poveže.

## Nocni HTML povzetki ur

Vsak dan ob 01:00 (Europe/Ljubljana) `indus-ure-worker-digest.timer` pripravi
HTML e-mail za prejšnji dan skladno z nastavitvami posameznega delavca:
omogočeno pošiljanje, prejemnik (privzeto šef) in pošiljanje praznih poročil.
Vsak mail predstavlja samo enega delavca. To niso Gmail osnutki in PDF ni pripet.

V glavi maila je povezava **Odpri dnevni povzetek**, ki po prijavi odpre samo-za-branje porocilo v INDUS URE. Naslov vsakega vpisa v mailu je normalna povezava, ki po prijavi odpre prav ta vpis v obrazcu za urejanje. Dostop preveri aplikacija: sef vidi vse povzetke, delavec samo svojega.

Povzetek je zgodovinski dnevni pregled: ze potrjeni ali arhivirani vnosi za ta dan ostanejo prikazani. Dostava je evidentirana po kombinaciji delavec + datum in se hrani 400 dni, zato ponovni zagon ne posilja duplikatov. PostgreSQL in JSON izvedba oba cistita stare evidence.

Ob neuspehu se storitev ponovi po 15 minutah (najvec 12 poskusov v 12 urah) in aplikacija ustvari sistemsko opozorilo. Ce je Gmail dovoljenje neveljavno, ga mora Bojan v Nastavitvah ponovno povezati.

Rocno preverjanje brez posiljanja e-mailov:

```bash
sudo -u indus-ure /usr/bin/node /opt/indus-ure/current/scripts/daily-worker-digest.js --dry-run
systemctl status indus-ure-worker-digest.timer --no-pager
```
## Samodejno čiščenje starih izdaj

Vsaka objava prek `scripts/deploy.ps1` po uspesnem preklopu namesti
`/usr/local/sbin/prune-indus-ure-releases` in samodejno obdrzi samo aktivno
izdajo ter dve najnovejsi povratni izdaji. To preprecuje, da bi stare izdaje
porabile disk. Za hiter rollback so tako vedno na voljo tri izdaje; dodatnih
map v `/opt/indus-ure/releases` ne brisi rocno, razen ob izrecnem servisnem
posegu.
## 8. Preverjanje po preklopu

- prijava za Bojana in Ibra;
- nov ad-hoc klient, opravilo, ura in priloga;
- izklopi Wi-Fi, ustvari testno opravilo/prilogo, nato ponovno poveži in
  preveri vrsto sinhronizacije;
- odpri ICS povezavo kot read-only koledar;
- prenesi testni ZIP iz uporabniškega menija;
- preveri stanje nočnega backupa in sistemska opozorila;
- preveri `journalctl -u indus-ure.service -n 100 --no-pager`.

## Rollback

Pred kodnim rollbackom preveri združljivost shrambe in CAS protokola po
OPERATIONS.md. Stara koda brez revision varovala ne sme sočasno zapisovati
z novo kodo. Obnova dumpa je ločen destruktiven poseg z izrecnim dovoljenjem;
ne pomeni običajnega rollbacka kode in lahko izbriše novejše poslovne vnose.

## Vzdrzevanje recovery navodil

Ob vsaki spremembi postopka varnostne kopije, obnove, lokacije datotek ali zahtevanih okolijskih nastavitev je treba v isti izdaji:

1. posodobiti ta dokument, OPERATIONS.md in generator `restoreGuide()` v
   `scripts/backup-indus-ure.js` (iz njega nastane `RESTORE-INDUS-URE.txt`);
2. ob naslednjem uspešnem backupu objaviti novo `RESTORE-INDUS-URE.txt` v Drive recovery mapi;
3. lastnika posebej opozoriti, da so se navodila spremenila.

Sprememba postopka brez posodobljenih navodil ni zaključena izdaja.
