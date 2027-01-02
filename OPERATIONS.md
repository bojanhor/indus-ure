# INDUS Ure – obratovanje, varna objava in obnova

Za prvo obravnavo incidenta glej [razvijalski priročnik](docs/RAZVIJALSKI-PRIROCNIK.md).
Datirani razdelki spodaj beležijo posamezne izdaje; dejansko aktivno izdajo pokaže `readlink -f /opt/indus-ure/current` na strežniku.

## Mesečni koledar: ročni vrstni red znotraj dneva

Enodnevno opravilo brez ure povleci nad ali pod drugo tako opravilo istega
dne. Črta na kartici pokaže mesto spusta. Na telefonu kartico najprej
pridrži; poteg pred pridržanjem premika koledar. Pri istem vlečenju se še
vedno ločeno označita ciljni datum ali dodajanje v skupino. Zaprta skupina
se po kratkem pridržanju razpre; prezgoden spust ne spremeni skupine ali datuma.

Posebnega načina za razvrščanje ni. Na izbrani kartici s tipkovnico uporabi
Alt+↑ ali Alt+↓. Dnevni pregled odpreš s klikom na glavo dneva.

Shrani se samo skupni `calendarOrder`; isti red uporabljata mesečni in dnevni
pregled. API ohrani mesta opravil, ki niso v vidnem filtru, in preveri pravice
ter obstoječi zaklep. Datumi, ure, dodelitve, skupine, obračuni in izvozi se s
sortiranjem ne spreminjajo. Ni migracije. Regresije: `calendar-order.test.js`,
`month-day-order.spec.cjs` in `task-drag-actions.spec.cjs`.

## Meje aplikacij in odgovornost

INDUS Ure in INDUS Fakture sta ločeni aplikaciji istega poslovnega lastnika
(Bojan Horvat). Skupna domena/prijava ne pomeni skupne poslovne baze ali
skupnega dovoljenja za spremembe kode. Poseg v Ure sam po sebi ne dovoljuje
posega v Fakture. Uporabnik je 15. 9. 2026 dovolil postopno razdelitev monolita
in povrnljivo objavo; obseg prve faze opisuje `MODULARIZATION-2026-09-15.md`,
zaključek dogovorjenih sklopov pa `MODULARIZATION-COMPLETE-2026-09-15.md`.

| | Ure | Fakture |
|---|---|---|
| URL | `https://ure.indus.si/` | `https://ure.indus.si/fakture/` |
| Proces | `indus-ure.service`, loopback 8123 | `indus-fakture.service`, loopback 8130 |
| Baza | `indus_ure` | `indus_fakture` |
| Izdaje | `/opt/indus-ure/releases/` | `/opt/indus-fakture/releases/` |
| Aktivna izdaja | `/opt/indus-ure/current` | `/opt/indus-fakture/current` |
| Skrivnosti | `/etc/indus-ure.env`, root-only | `/etc/indus-fakture.env`, root-only |
| Objava | `scripts/deploy.ps1` in `deploy-indus-ure` | ločen `verify:preproduction`, PostgreSQL QA in `deploy-indus-fakture` |

Ure repozitorij: `https://github.com/bojanhor/indus-ure.git`. V Windows je
delovna kopija v `work/indus-ure`. Fakture imajo svoj repozitorij/direktorij,
testne dokaze in pravila; ta navodila jih ne nadomeščajo.

## Google prijava in produkcijska LAN podpora

- Običajna prijava je Google OAuth. Delavec brez povezane Google prijave
  lahko obstaja v evidenci; to mu samo po sebi ne omogoči spletnega dostopa.
- Od 14. 10. 2026 se neprijavljen zunanji obisk samodejno preusmeri na Google.
  Po izrecni odjavi ali neuspešni/prekinjeni prijavi ostane ročni gumb, da ni
  zanke preusmeritev. Že prijavljen obisk ne zahteva dodatne poizvedbe o prijavi.
- Na dovoljenem LAN se brez posebnega URL parametra pokažeta Google in osebna
  prijava z e-pošto. `/api/auth/options` določi možnosti na strežniku;
  `/api/auth/lan-login` zahteva isti zaupanja vreden LAN proxy, JSON in isto
  spletno izhodišče. V produkciji je osebna prijava na voljo le prek HTTPS.
- Osebna gesla INDUS niso gesla za Gmail. Šef jih nastavi ali izklopi v
  **Nastavitve → Delavci → Geslo za prijavo v LAN**, po shranitvi e-pošte.
  Vsako geslo ima 12–128 znakov in lasten naključni salt/scrypt hash.
  Obstoječi uporabniki nimajo samodejno nastavljenih osebnih LAN-gesel.
  Stari zgodovinski hashi in podporno geslo se za osebno prijavo ne sprejmejo.
  Ponastavitev/izklop prekliče prejšnje osebne LAN-seje tega uporabnika;
  Google seje ohrani. Osebni hash se ne izvaža v uporabniški/recovery backup,
  poslovni Undo ali javne profile. Po obnovi sanitiziranega recovery paketa je
  treba osebna gesla nastaviti znova; uporabniška obnova obstoječa gesla ohrani.
- Ločena podporna prijava z izbiro uporabnika in geslom obstaja tudi v
  produkciji, če je `LAN_SUPPORT_LOGIN_ENABLED=true` in je podporno geslo
  dolgo najmanj 24 znakov. Skrivnost ostane samo v okoljski datoteki.
- Zahteva mora priti prek lokalnega Nginx proxyja, ki prepiše `X-Real-IP`
  z dejanskim naslovom odjemalca. Koda sprejme le omrežje `192.168.50.*`;
  `TEST_LOCAL_NETWORK` mora biti natančno `192.168.50.`. Node ostane vezan na
  `127.0.0.1`, port 8123 ne sme biti javno dostopen.
- Vstop: `https://ure.indus.si/?lan_support=1` iz dovoljenega omrežja.
  Spreminjanje parametra URL ne obide preverjanja omrežja, gesla ali CSRF.
- `/api/test-login` je skupna pot za ločeno testno prijavo in ozko LAN
  podporo. `INDUS_URE_TEST_MODE=true` sam v produkciji ne deluje.
- Po šestih neuspelih poskusih je prijava začasno omejena. Seje uporabljajo
  HttpOnly/Secure/SameSite cookie in CSRF. Ob izključitvi podpore preveri
  tudi preklic že ustvarjenih podpornih sej; sprememba zastavice sama ne
  pomeni preklica obstoječega piškotka.

Osebna prijava uporablja isti strežniški opt-in `LAN_SUPPORT_LOGIN_ENABLED`,
vendar ni odvisna od vrednosti skupnega podpornega gesla. Omejitev poskusov
upošteva dejanski LAN IP in račun, ne skupnega loopback naslova Nginxa.
Za omejitev velja 6 neuspelih poskusov v 10 minutah. Podporni URL ostaja ločen
in ga običajna prijavna stran ne ponuja. `X-Real-IP` mora Nginx vedno prepisati;
prihajajoči `X-Forwarded-For`, poljubno ime domene ali `?lan_support=1` niso dokaz LAN.

Povrnitev te spremembe: prejšnja izdaja `27ab379`; brez spremembe SQL sheme.
Novi `users.*.lanPasswordHash` in `sessions.*.authMethod` sta aditivna. Stara
izdaja osebne prijave ne izvaja, sicer pa podatke ohrani. Povrnitev kode sama
ne prekliče že izdanih sej; po potrebi jih je treba preklicati ločeno.

## Tehnična konfiguracija

### Ločeni vrsti prevoza in koledar (26. 10. 2026)

Nastavitve → Delavci → Obračun delavca ločijo:

- `commuteKmOneWay`: razdalja dom–podjetje v eno smer;
- `commuteKmRate`: EUR/km za prevoz do podjetja (razdalja × 2, enkrat na
  dan z upravičenim vpisom; brez malice ali dela od doma);
- `workerOwnVehicleKmRate`: EUR/km za službeno vožnjo do strank z lastnim
  vozilom; kilometri se še naprej vnesejo pri posameznem vpisu.

Dokler nova tarifa ni shranjena, podeduje dosedanjo učinkovito postavko
delavca. Shranitev obračunskih nastavitev jo zapiše samostojno, tudi če
starejši odjemalec pošlje samo drugo postavko. Nič je veljavna vrednost.
Stroški, ki se zaračunajo stranki, ostajajo neodvisni.

Predogled, dnevni razrez, povzetek in XLSX ločijo obe razdalji in zneska.
Novi obračuni shranijo obe postavki in zneska, zato poznejše spremembe
nastavitev ne spreminjajo shranjenih obračunov. Zgodovinski obračuni ohranijo
staro obliko in znesek; prikaz razdeli le informativni del prevoza. Morebitni
cent zaradi starega skupnega zaokroževanja ostane pri službenem prevozu.
Za ta primer XLSX vsebuje izrecno razliko zaokroževanja. SQL shema je ista.

Povrnitev kode pred uvedbo dveh postavk je varna samo pred nastankom novih
obračunov z ločenima tarifama. Stara koda teh polj ne razume in pri
normalizaciji lahko preračuna oba prevoza po stari skupni tarifi. Pozneje
je potreben združljiv popravek naprej oziroma povrnitev UI ob ohranitvi
novega obračunskega modula; ne slepo preklapljanje stare kode ali vračanje
celotne baze čez nove uporabniške vnose.

Odstranjeni so novi pikčasti ročaji za razvrščanje v mesečnem in dnevnem
koledarju. Shranjeni vrstni red in razvrščanje večdnevnih opravil po dolžini
ostajata; pridržanje za premik datuma/termina ter robni ročaji za ure ostanejo.
Nov obrazec ob mesečnem + ponuja Odsotnost z izbranim datumom. Prehod ne
ustvari vpisa ur in ohrani nedokončan osnutek opravila. Delavec izbira samo
svojo odsotnost, šef pa katerega koli delavca.

Rezultat iskanja je v mesečnem pogledu mogoče pridržati in povleči na dan.
Nedatiran dogodek dobi datum, časovni ohrani obe uri, večdnevni pa dolžino.
Dodelitve se ne pošiljajo znova; veljajo obstoječe pravice, zaklepi in
revizijska zaščita zapisa. Kratek dotik odpre urejevalnik; dotik z drsenjem
pred pridržanjem premika seznam rezultatov. Ni dodatnega dragpada.

#### Dokaz objave 26. 10. 2026

Produkcija: `004229c`, prejšnja izdaja `41b524c`; GitHub `origin/main`
vsebuje oba izvedbena commita (`fed6bc2`, `004229c`). Pred preklopom je bila
ustvarjena in preverjena kopija `indus-ure-recovery-20261026T043822Z.tar.gz`.
Preverjeni so lokalni arhiv, ponovni Drive read, velikost/MD5, berljivi CSV
in navodila za obnovo. Retencija lokalno/Drive ter media GC: success.

Na končni kodi: Windows 354 uspešnih enotskih testov + 1 namensko preskočen;
strežnik 355/355; Chromium 119/119; Firefox 26 uspešnih + 3 namensko
preskočeni testi, ki zahtevajo Chromiumov dispatcher dotika. PostgreSQL:
34 svežih preverjanj, 1 restore, 2 recovery in 4 upgrade/rollback, skupaj 41.
Kopija produkcijske baze po normalizaciji ohrani vse stare finančne vrednosti
in postavke. Preverjeni so različni tarifi, ničelna tarifa, enkratni dnevni
prevoz, nespremenljivost potrjenih obračunov in XLSX formule/zaokroževanje.
Povrnitev stare kode je bila preverjena nad starimi podatki; za nove obračune
z ločenima tarifama velja omejitev povrnitve, opisana zgoraj.

Razvojni prehodi so odkrili izgubljeno vrnitev iz odsotnosti v dnevni pogled
in skupno stanje testnih odsotnosti; oboje je popravljeno in pokrito z
regresijskim testom. Popravljen je bil tudi test centnega zaokroževanja.
En prehoden ECONNRESET pri prijavnem testu ni bil ponovljen v končnem prehodu.

Produkcijski brskalniški pregled: šef in Ibro, novi gumb Odsotnost in njegov
datum, odsotnost brez izbire drugega delavca, brez dragpadov, ločen povzetek
prevozov; pri vseh petih aktivnih delavcih nova privzeta tarifa ustreza
dosedanji. Dodatno: obstoječe opravilo se odpre/zapre brez spremembe,
priloga HTTP 200, obračunski pogled deluje. Ni poslovnih zapisov in ni JS napak.
Vizualno pregledani posnetki mobilne širine. Dejanski premiki/saves so bili
izvedeni samo v izolirani aplikaciji, z miško in simuliranim dotikom; to ni
preizkus na fizičnem telefonu. Storitev je aktivna, backup timer vključen,
brez opozoril v pregledanem intervalu po objavi. Štiri zaključene točke so
odstranjene iz Google TODO z revizijsko zaščito.

### Dovoljenja za vpis ur (25. 10. 2026)

Šef določi ciljne izvajalce v **Nastavitve → Delavci → Lahko vpisuje ure za**
in klikne Shrani pri posameznem delavcu. Izbrati je mogoče aktivne delavce,
vključno s sabo in zunanjimi izvajalci. Prazna izbira onemogoči vpis ur.
Posamezen vpis je še vedno samo za enega izvajalca; šef lahko vedno izbira vse.
To ne razširi dostopa do tujih opravil, obračunov ali odsotnosti. Delavec
odsotnost še naprej vpisuje samo zase, dodeljevanje sodelavcev planiranju pa
ostane ločeno od dovoljenj za vpis ur.

Brez izrecno shranjene nastavitve ostane dosedanje pravilo zase/zunanji.
Stara prezrta polja `timeEntryForIds` sama ne podelijo nobenih novih pravic:
upoštevajo se samo skupaj z `timeEntryPermissionsConfigured: true`, ki ga
postavi šefovski API. API preveri aktivne ID-je, hrani tudi prazen seznam,
ob odvzemu pa zavrne nove vpise in spreminjanje ur tudi iz zastarelega
obrazca, časovnice ter stare poti `/api/entries`. Normalni zapis profila
brez polja dovoljenj nastavitev ohrani. Audit vsebuje prejšnji in novi
učinkoviti seznam. Neaktivni/odstranjeni cilji ne ostanejo pooblaščeni.

Gre za aditivno polje uporabniškega JSON, brez spremembe SQL sheme in brez
spreminjanja obstoječih vpisov. Povrnitev kode na `0d8ee39` vrne prejšnje
fiksno pravilo zase/zunanji (torej novih omejitev ali razširitev ne upošteva).
Po povrnitvi in ponovni nadgradnji je treba dovoljenja pregledati, saj stara
normalizacija v seznam lahko ponovno doda uporabnika samega.

Objavljeno kot `41b524c`; prejšnja izdaja `0d8ee39` ostane za povrnitev.
Pred preklopom je uspešno preverjena kopija
`indus-ure-recovery-20261025T101655Z.tar.gz` (lokalni arhiv, Drive velikost/MD5,
sveže branje, navodila za obnovo, CSV; tudi vsa tri čiščenja uspešna).
Pravih dovoljenj ob objavi nismo spreminjali (`explicitlyConfigured: []`).

Končni prehodi: Windows 352 uspešnih enotskih/API testov in en namensko
preskočen; Linux 353/353. Chromium 115/115; Firefox 23 uspešnih in dva
namensko preskočena testa Chromiumovega dotika. PostgreSQL/obnova/nadgradnja/
povrnitev 39 preverjanj. Novi brskalniški test uporablja novo testno delavko
z osebno LAN prijavo: šef s kljukicami dodeli pravico, delavka prek obrazca
vpiše sodelavčeve ure, odvzem pa zavrne zastareli zapis in premik časovnice.
Preverjeni so tudi prazen seznam, neveljavni ID-ji, samo en izvajalec in
nespremenjena omejitev odsotnosti. Testi ne pomenijo testa na fizičnem telefonu.

Produkcijski bralni preizkus: vseh pet aktivnih kartic dovoljenj, delavčev
obrazec, odsotnost, odpiranje/zapiranje obstoječega opravila brez spremembe,
priloga HTTP 200 in obračunski pogled; brez poslovnih zapisov ali JS napak.
Storitev in backup timer aktivna, v preverjenem intervalu ni opozoril.
Opravljena točka odstranjena iz Google TODO po preverjanju objave.

Dnevni pogled (19. 10. 2026): kratek klik/dotik na dogodek odpre urejevalnik.
Premik časovnega ali celodnevnega dogodka se omogoči po 400 ms pridržanja
z miško, pisalom ali dotikom; črtkan okvir označi pripravljenost. Spust brez
premika še vedno odpre dogodek. Poteg pred pridržanjem samo pomika pogled.
Trajanje se spreminja samo prek desnih kontrol zgoraj/spodaj, ne prek
nevidnih robnih območij. Pri miški se ti kontroli odzoveta takoj, pri dotiku
po obstoječem pridržanju. Navaden kazalec ne kaže več rokice za vlečenje.
Regresijski prehod vključuje klike, počasne dotike, tresljaj, premik, resize,
prenos pointer capture, pinch in vrnitev iz urejevalnika v Chromiumu/Firefoxu.

Od 17. 9. 2026: `/var/lib/indus-ure/app-config.json`, šefovski obrazec v nastavitvah,
atomaren zapis in prejšnja različica. Podrobnosti, privzete omejitve, validacija ter
omejitve povrnitve: [TECHNICAL-CONFIG-2026-09-17.md](TECHNICAL-CONFIG-2026-09-17.md).

## Pravila shranjevanja in sočasnosti

- HTTP branje ne shranjuje normalizacije. Združljivostna normalizacija
  ostane samo v pomnilniku; obstojna normalizacija teče pred odprtjem HTTP
  porta v `migratePostgresNormalization()`.
  Življenjski cikel shrambe in predpomnilnik posamezne zahteve sta v
  `outputs/storage.js`; relacijski mehanizem ostaja v `outputs/postgres-store.js`.
- `PostgresStore.load()` uporabi eno transakcijo `REPEATABLE READ READ ONLY`.
  Vseh dvanajst skupin podatkov zato pripada istemu trenutku.
- `save()` sprejme samo isti objekt, ki ga je vrnil `load()` tega store-a.
  Revizijo hrani zasebno; ne zaupamo reviziji iz zahtevka ali kopiranega JSON.
- V transakciji zaklene `indus_meta/storage_revision`, primerja izvorno
  revizijo in ob neskladju zavrne celoten zapis z `STALE_SNAPSHOT` / HTTP 409.
  To je varovalo celotnega poslovnega posnetka: tudi neodvisna zunanja
  sprememba lahko zahteva svež preizkus/ponovitev. Ne združujemo obračunov
  na slepo in ne ponavljamo zunanjih pošiljanj avtomatično.
- V bazo se zapišejo samo spremenjene entitete. Brisanje obravnava samo ID-je,
  ki so bili v izvorni različici in so iz nove namerno odstranjeni. Ni več
  množičnega `DELETE ... NOT IN` nad posnetkom ali upsertov nespremenjenih vrstic.
- Prijava prebere samo ustrezno sejo/uporabnika; poslovna mutacija ponovno
  uporabi en zahtevi pripadajoč posnetek. Priloga prebere samo svoje povezave
  na opravila, dolgove in začasno nalaganje ter ohrani iste dostopne pravice.
- Splošni obračunski pogledi še lahko potrebujejo celoten poslovni posnetek.
  To ni popolna pretvorba vseh poti na neposredne SQL poizvedbe ali delitev
  monolita. Glavni odstranjeni stroški so ponovljena branja in nespremenjeni zapisi.

### Zunanje skripte

Uporabi `PostgresStore` iz **trenutne** izdaje: `load()`, spremeni vrnjeni
objekt, `save()`. Ob konfliktu ustavi operacijo, ponovno preberi podatke ter
ponovno preveri namen spremembe. Ne kopiraj starega rezultata na novo prebran
objekt, da bi obšel revizijo. Ne uporabljaj knjižnice iz stare izdaje ali
neposrednih `UPDATE/DELETE` na poslovnih tabelah med uporabo aplikacije.
Revizijska zaščita ne more zaščititi pred administratorjem, ki jo obide.

## Ure – opravila, povezave, koledar in delavci (4. 11. 2026)

Delavci se odprejo strnjeno. Skupni Shrani pošlje samo spremenjene profile;
strežnik preveri vlogo šefa, izhodiščne profile in vsa polja ter shrani en
posnetek. Konflikt ali neveljavna druga vrstica ne shrani prve. Zavrzi/X
ne pišeta. Ustvarjanje, odstranitev, ponovna aktivacija in LAN-geslo ostajajo
ločena izrecna dejanja; neshranjene spremembe jih ustavijo, da se ne izgubijo.

Ročno – brez datuma ohranja kategorije in vrstni red ročnega seznama.
Ločena kljukica v iskalniku se ob koncu iskanja ponastavi. Mesečne pasice
se poravnajo samo čez dneve istega segmenta; dnevi brez takega dogodka nimajo
praznih stez. Krajše pasice ostanejo zgoraj. Komentar odsotnosti je neobvezen
in viden dovoljenim osebam v internem koledarju; v zunanji izvoz ne gre.

Deli dogodek ponudi obstoječi PDF ali navadno povezavo brez skrivnosti.
Pri odpiranju strežnik preveri sejo, koš in vlogo/avtorstvo/dodelitev. Za
udeleženca vrne dostopno dodelitev istega dogodka, za nepovezanega uporabnika
pa napako brez razkritja vsebine. PostgreSQL pri zahtevku za dopolnitev išče
zgoščeni žeton pri skupnem opravilu, z združljivostjo za stare dodelitve.
Rok veljavnosti ostane obvezen; komentar zahtevka je samo za naslovnika.
Prava povezava iz TODO ni vključena v Git, testne podatke ali posnetke.

Ni migracije ali popravkov obstoječih poslovnih zapisov. Povrnitev na
`4d269ce` vrne prejšnji UI in prejšnjo napako povezav; stara koda novega
komentarja odsotnosti ne prikazuje. Poseg ne spreminja Faktur, Nginxa ali
pravil za kopije.

Objavljeno: `b8c8fc6`, prejšnja izdaja `4d269ce`. Sveža preverjena kopija
`indus-ure-recovery-20261104T133634Z.tar.gz` (lokalni arhiv, sveže Drive
branje, velikost/MD5, oba CSV in navodila). Med pripravo je zmanjkalo prostora
na začasnem tmpfs; oba kandidata tega posega sta bila odstranjena, končni
kandidat znova pripravljen. Nespremenjeni lockfile in node_modules sta bila
primerjana z delujočo izdajo. Na končnem kandidatu: Windows 357 uspešnih in
1 namensko preskočen; Linux 358; Chromium 134; Firefox 40 in 3 namensko
preskočeni; PostgreSQL 36 fresh, 1 restore, 2 recovery in 4 upgrade/rollback.

Produkcijski bralni smoke: delavci/filtri/koledar/odsotnost/deljenje,
Ibrova povezava do obstoječega opravila, priloga HTTP 200 in obračun, brez
poslovnih zapisov. Konkretni primer iz e-pošte je v košu od 3. 11. 2026 ob
11:51 po lokalnem času: dostop je pravilno zavrnjen, dogodek ni bil obnovljen.
Dostop avtorja pri dodelitvi izključno drugemu in zahtevek s preizkusnim
žetonom sta bila preverjena v izolirani PostgreSQL bazi, brez pošiljanja
prave e-pošte. Po preverjanju iz TODO odstranjenih osem točk in pripadajoče
slike; ponovno branje je potrdilo prazen seznam.

## Iskanje in PDF nastavitve (19. 11. 2026)

Iz urejevalnika planiranega opravila sta odstranjeni zgornja bližnjica za
vpis ur in njena kopija v nogi obrazca. Samostojni »Vpis ur«, obstoječi
povezani vpisi/osnutki ter zaščita pred podvojenim vpisom ostanejo.
Iskalnik ob zelenem statusu zaključenega vpisa uporablja isti ločeni ikoni
potrjenega obračuna izvajalca in stranke kot dnevni koledar. Oznaki sta
samo informativni in ne potrjujeta ničesar.

»Prenesi PDF« v obračunu strank najprej odpre nastavitve. Prve tri izbire
so ime/vzdevek, točen čas od–do in ure dogodkov s skupnim seštevkom.
Obstoječi izbiri naziva izvajalca in datumov ostaneta za njimi. Izklop ur
skrije tudi seštevke (izrecen dogovor uporabnika). Novi `showTimes` je
privzeto false; izrecno vključen pokaže dejanski vpisani interval, medtem
ko so količine ur še vedno obračunske ure stranke. Te se zato lahko
razlikujejo od dolžine prikazanega intervala. Noben obračun se ne preračuna.
Nastavitve ostanejo lokalne za uporabnika/kontekst in veljajo tudi za PDF
v Gmail osnutku; pošiljanje e-pošte ni del tega posega. Preklic panela ne
ustvari prenosa. Izvoz se začne šele ob izrecnem kliku v panelu, kar ohrani
uporabniško potezo za mobilni prenos.

Regresije: `todo-november-19.spec.cjs`, razširjeni `todo-report-options`
in 32 kombinacij PDF prikaza v `time-entry-client-required.test.js`.
Stare regresije povezanih vpisov preverjajo združljivost obstoječih
osnutkov brez odstranjene UI bližnjice. SQL shema in poslovni podatki se
ne spreminjajo; povrnitev kode na `43e67a0` zadošča, brez obnove baze.

Objavljeno kot `a0fb1b8`. Lokalni strežniški prehod: 357 uspešnih in en
namenski Windows skip; celotni Chromium: 139 uspešnih; Firefox: 48 uspešnih
in 3 namensko preskočeni testi dotika. Obvezni strežniški prehod na točnem
kandidatu je uspešen, vključno s PostgreSQL: 38 fresh + 1 restore +
2 recovery/CSV + 4 production-clone/rollback. Vizualno preverjena oba
dejanska PDF (vse vključeno ter samo točen čas brez imen, ur in seštevkov).

Pred preklopom preverjena kopija
`indus-ure-recovery-20261119T100511Z.tar.gz` (209129140 B), SHA-256
`7943caa78053eda8a3e748a026a6d3dd0fb74cd59eb5f951fe412bbc438e6567`.
Potrjeni lokalni arhiv, Drive velikost/MD5/sveže branje, navodila in oba
berljiva CSV (607 dogodkov, 420 vpisov ur); označena točka pred objavo.

Produkcijski Chromium je brez poslovnih zapisov preveril odstranjeno
bližnjico, obe obračunski ikoni v iskanju, panel pred prenosom PDF in
preklic brez zahteve za prenos. Mobilni prikaz panela in iskanja je
vizualno preverjen; to ni test na fizičnem telefonu. Ni JS napak, odprto
opravilo je po zaprtju nespremenjeno. Vseh 116 potrjenih obračunskih
zapisov je pred/po povsem enakih: kontrolni odtis celotnih JSON zapisov
`71ab31cde6d7657bafefc453e34bbd5d`. Javni/lokalni health sta uspešna,
storitev in backup timer aktivna, po objavi v pregledanem dnevniku ni
opozoril. Fakture in skupni Nginx nista bila spreminjana. Tri objavljene
točke so odstranjene iz Google TODO s preverjanjem revizije dokumenta.
Namestitev nespremenjenih odvisnosti je izpisala 9 moderate opozoril;
posodabljanje knjižnic ni del tega posega.

## Večdnevna pasica na zadnji ponedeljek

Primer »Izdelava omare lupilec« (21.–23. 11. 2026) je bil v šefovskem
koledarju prisoten, vendar brez vidnih podatkov na ponedeljkovem delu.
`appendMonthMultiDayLanes()` je ponavljanje naslova in izvajalcev izrecno
izključil, kadar je bil ponedeljek zadnji dan dogodka. Pogoj je zdaj
`actualStart || startsNewWeek`: naslov, imena in avatarji se ponovijo na
vsakem začetku tedenske vrstice, tudi na zadnjem dnevu ali pri dogodku,
ki se je začel v prejšnjem mesecu. Vmesni dnevi ostanejo povezane pasice.
Filtri, pravice, datum, dodelitve in poslovni podatki se ne spreminjajo.

Regresija `calendar-order.spec.cjs` je pred popravkom ponovila manjkajoč
ponedeljkov naslov. Pokriva sobota–ponedeljek, nedelja–torek in daljši
razpon iz prejšnjega meseca, šefovski/delavski pogled, računalniško in
telefonsko širino ter odpiranje brez spremembe datuma. Statična regresija
v `http-shell.test.js` je usklajena z novim pravilom. Povrnitev kode na
`a0fb1b8` ponovno uvede prazni zadnji ponedeljek; obnovitev baze ni potrebna.

Objavljeno 19. 11. 2026 kot `ecd840b` (izvedba `66478c9`, uskladitev
statičnega testa `ecd840b`). Celotni Chromium: 140 uspešnih; Firefox:
49 uspešnih in 3 namenski preskoki dotika. Lokalni `npm test`: 357 uspešnih
in en Windows skip; končni strežniški kandidat: 358 uspešnih. PostgreSQL
QA/restore/upgrade: 38 + 1 + 2 + 4 uspešna preverjanja, rollback na `a0fb1b8`.

Preverjena predobjavna kopija `indus-ure-recovery-20261119T162508Z.tar.gz`
(209137693 B), SHA-256
`e310e684c75e74f8a2cc8a2175849a27a727749a320dc675f3c41c050b3d5842`.
Potrjeni lokalni arhiv, Drive velikost/MD5/sveže branje ter berljiva izvoza
(603 dogodki, 420 vpisov ur). Aktivna storitev in backup timer, oba health
odgovora uspešna, po preklopu v pregledanem dnevniku ni opozoril.

Pred/po preklopu je 117 potrjenih obračunov nespremenjenih (odtis celotnih
zapisov `9838f7a83254644b7cba761ef2185d92`), enako dogodek z dodelitvami
(`18fb0f65e3e17ab1ad2df1ac0c0e1f32`). Med predhodnim testiranjem, pred
zajemom teh odtisov, je uporabnik Bojan ob 17.16 po lokalnem času premaknil
dogodek na 20.–22. november. Produkcijski smoke je zato prilagojen svežemu
razponu: na 20. novembru so vidni avatar, Ibro in naslov; ponedeljkov zaključek
je preverjen na izoliranih podatkih, ne s prestavljanjem poslovnega dogodka
nazaj. Produkcijski brskalnik je blokiral poslovne zapise, ni JS napak;
vizualno preverjeni računalniška in telefonska širina (ne fizični telefon).
Fakture in skupni Nginx nista spremenjena. Devet moderate opozoril ob
namestitvi nespremenjenih odvisnosti ostaja zunaj tega prikaznega popravka.

## Datum skupine in njenih opravil

V skupini brez datuma ima vsako opravilo svoj termin. Koledar pokaže
datirana opravila na njihovih dnevih. Datirana skupina se v mesečnem
pogledu pokaže kot ena razširljiva kartica. Njena celodnevna opravila
prevzamejo celoten razpon, opravila z uro pa prvi dan in ohranijo svoje
ure. Izrecen premik posameznega opravila na drug dan ga izloči samo iz
datirane skupine. Ob odstranitvi datuma ali razpustitvi zadnji skupinski
datumi ostanejo. Za povrnitev prejšnjih datumov uporabi Undo.

Ob prvi nastavitvi datuma strežnik preveri vse aktivne člane. Če bi
prepisal obstoječi datum, PUT vrne 409 `group_date_confirmation`.
Urejevalnik šele po potrditvi ponovi zahtevek z `dateConfirmation`;
spremenjen nabor prepisov zahteva novo potrditev. Skupina in datumi
dodelitev se shranijo skupaj. Stari `inheritDate` ni več merodajen:
za prikaz in izvoz velja `TaskGroups.effectiveTodo`, brez migracije ob
branju. Regresije: `month-placement-api.test.js`, `google-calendar.test.js`
in `task-groups.spec.cjs`.

## Organizacijske skupine opravil

Spodaj je opis prvotne izdaje iz novembra 2026. Za veljavna pravila
premikanja in dedovanja datumov glej [Datum skupine in njenih opravil](#datum-skupine-in-njenih-opravil).

Skupine so neodvisne od strank in dodelitev. V pogledu »Ročno« imajo
lastno nujnost in položaj; vrstni red znotraj skupine uporablja obstoječe
prioritete posameznih dogodkov. Vlečenje deluje tudi na telefonu s
pridržanjem. Včlanitev je vedno na ravni dogodka (vsi izvajalci), z največ
eno skupino na dogodek; gnezdenje ni mogoče. Zaključevanje ali pretvorba v
vpis ur odstrani članstvo. Koš ga ne razkrije; obnovitev vrne članstvo, če
skupina še obstaja. Razpustitev ne izbriše ali odklene dogodkov.

Šef, lastnik in delavec z vsaj enim aktivnim dodeljenim dogodkom lahko
urejajo vidno skupino. Odgovori API in koledarska povezava vrnejo samo
dovoljene dogodke. Relacije in metapodatki se shranijo v obstoječi
PostgreSQL `indus_meta` posnetek (ločeni zbirki `taskGroups` in
`taskGroupMembers`), brez spremembe SQL sheme. Revizijsko varovalo in
obstoječi Undo pokrivata urejanje, razvrščanje in razpustitev; rollback
kode skrije skupine, podatki ostanejo v metapodatkih. Nove skupinske
postavke v Undo ob povratku na staro kodo niso podprte.

Skupinski termin je ločen v mesečnem/dnevnem koledarju. V dnevnem
pogledu ni ročajev za premik ur skupine; spremeni jih v njenem modalu.
V mesečnem koledarju lahko premakneš samo termin skupine, ne njenih
dogodkov. Google/ICS izvoz vključi lastni termin ter naslove in varovane
povezave za dovoljene člane (brez opisa skupine ali tujih dogodkov).
Ne vstopa v izračun dnevnih ur, obračunov ali v CSV vpisov ur. Celotni
recovery in brskalniški backup vključita skupinske metapodatke in povezave.

Objavljeno 24. 11. 2026 kot `3cf1105`, prejšnja izdaja `ecd840b`.
Chromium 143/143; Firefox 51 uspešnih in 4 namensko preskočeni testi
dotika; končni ciljni Chromium 3/3. Strežniški `npm test` 359/359;
PostgreSQL 39 fresh + 1 restore + 2 recovery/CSV + 4 upgrade/rollback.
Zasebnost Google opisov in neposredne povezave so preverjene z izoliranimi
podatki, brez ustvarjanja testne skupine v produkciji.

Preverjena predobjavna kopija `indus-ure-recovery-20261124T084039Z.tar.gz`
(209052497 B), SHA-256 `6fe5baa75fc8fde3ac77b4b5b08e22cf5ff71419922e298e4922d509def6a0d3`.
Lokalni arhiv, Drive velikost/MD5/sveže branje, navodila in berljiva izvoza
so potrjeni. V produkciji sta Bojan in Ibro odprla obrazec ter koledar
brez poslovnih zapisov in JS napak; Google planiranje povezano in vključeno.
Vseh 118 potrjenih obračunov je ostalo nespremenjenih (`946f1a61c4f1a7f544e34ae5d1d1799a`).
Storitev, backup timer in oba health odziva so uspešni. Fakture in skupni
Nginx nista bila spreminjana.

### Obrazec, fokus in iskanje skupin

Izdaja `96b8de5` z dne 24. 11. 2026 uporablja slog modalnega
urejevalnika ter skupne ikone za enaka dejanja. Po ustvarjanju se ročni
seznam pomakne do skupine, fokusira njen gumb in jo začasno poudari.
Iskanje najde skupino po imenu ali opisu ter pod njo zamakne samo dogodke,
ki ustrezajo poizvedbi in aktivnim filtrom. Povezava do skupine ne širi
pravic na njene dogodke. Ni spremembe podatkovnega modela; povrnitev kode
na `3cf1105` ohrani skupine in dogodke.

Chromium 144/144, Firefox 52 uspešnih in 4 namenski preskoki, končni
ciljni Chromium 7/7, strežniški `npm test` 359/359 ter PostgreSQL
QA/restore/upgrade 39 + 1 + 2 + 4. Preverjena predobjavna kopija
`indus-ure-recovery-20261124T085853Z.tar.gz` (209066237 B), SHA-256
`f221e3707a35e9e925e0091331dbcda4646d85d365692dd4d92788c438268edc`.
V produkciji preverjena obrazec in koledar za šefa in Ibra ter iskanje in
skok do obstoječe skupine za šefa. Obstoječa skupina in 118 potrjenih
obračunov so nespremenjeni. Poslovnih zapisov v preizkusu ni bilo; oba
health odziva uspešna.

### Vlečenje iz iskalnika v opravila

V Opravilih je mogoče povleči aktiven zadetek na glavo organizacijske
skupine ali pred/za združljiv dogodek v ročnem vrstnem redu. Če je izbran
drug prikaz Opravil, ga začetek vlečenja preklopi na »Ročno – vse«; navaden
klik prikaza ne spreminja. Na telefonu je za začetek potrebno pridržanje;
poteg pred pridržanjem še vedno drsi po zadetkih oziroma strani.

Med vlečenjem iskalni panel ni lepljiv, zato ne zakriva ciljev. Preklic,
izpust brez premika ali zunaj cilja ne shranijo spremembe. Uporablja se
obstoječi `POST /api/todos/reorder` z obstoječimi pravicami, revizijo in
Undo. Izpust ne spreminja datuma, časa, statusa ali izvajalcev. Prazna
skupina nima pojasnjevalnega besedila; cilj je njena glava. V koledarju se
vlečenje iz iskalnika še vedno uporabi za premik termina.

Objavljeno 24. 11. 2026 kot `9f18d17`; povrnitev kode na `96b8de5` ne
zahteva obnove baze. Chromium 146/146, Firefox 53 uspešnih in 5 namenskih
preskokov dotika, strežniški `npm test` 359/359, PostgreSQL
QA/restore/upgrade 39 + 1 + 2 + 4. Preverjena predobjavna kopija
`indus-ure-recovery-20261124T090822Z.tar.gz` (209068499 B), SHA-256
`3240d1c61e31fe468ff513e9ea182c329132fb2c0b6027d78fe3753700325a7d`.
V produkciji je bil začetek in preklic vlečenja preverjen s šefovskim
in delavskim računom brez poslovnih zapisov. Obstoječa skupina in 118
potrjenih obračunov so nespremenjeni; oba health odziva sta uspešna.

## Obvezni postopek objave Ure

### Ločeni obračunski zaklepi (18. 11. 2026)

Potrditev stranki varuje strankine in skupne podatke, ne še odprtega
obračuna delavca. Potrditev delavcu varuje njegove in skupne podatke.
Šef v delno zaklenjenem urejevalniku spreminja samo dovoljeno stran:

- ob potrjeni stranki: `billingHourlyRate`, `billingKm`, `workFromHome`;
- ob potrjenem delavcu: `clientBillableMinutes`, `clientKm`, `clientVehicle`,
  `warranty`, `notes`, `material`;
- datum, čas, izvajalec, stranka, naslov, status, priloge in brisanje ostanejo
  zaklenjeni ob katerem koli potrjenem obračunu. Pri dveh potrjenih straneh
  je obrazec samo za branje. Običajni delavec te izjeme nima.

`POST /api/todos/:id/settlement-fields` sprejme samo izrecno spremenjena
polja. Strežnik preveri sveže stanje obeh obračunov, vlogo, dovoljene ključe,
vrednosti, revizijo in urejevalni zaklep. Potrditev med odprtim obrazcem
zavrne poznejši zapis. Sprememba ima zgodovino in poslovni Undo; ne ustvarja
novih poračunov in ne spreminja potrjenih posnetkov, plačil ali arhivskih oznak.
Ta omejena pot ne shranjuje spremembe kot navidezno uspešne brez povezave.
Stare polne PUT-zahteve, brisanje in premiki časa ne morejo obiti zaklepa.
Hitri popravek naslova v poročilu in paketna menjava stranke prav tako
spoštujeta delavčev potrjeni obračun.

Ni migracije podatkov. Kodni rollback na prejšnjo izdajo ponovno uvede
preširok zaklep stranke; že shranjene veljavne delne popravke ohrani.
Ni razloga za obnovo stare baze. Regresije so v
`tests/e2e/settlement-field-locks.spec.cjs` (Chromium in Firefox) in
`scripts/postgres-integration.js`; primerjajo celotne potrjene posnetke
pred in po dovoljenem popravku ter preverijo Undo in zavrnjene zahteve.

Objavljeno kot `43e67a0`, prejšnja produkcijska izdaja `b8c8fc6`.
Celotni Chromium prehod: 137 uspešnih; Firefox: 43 uspešnih in 3 namensko
preskočeni testi dotika. Strežniški `npm test` je uspešen; PostgreSQL:
38 fresh + 1 restore + 2 recovery/CSV + 4 production-clone/rollback.
Prvotno zastarelo preverjanje besedila opozorila je usklajeno z novim
zaklepom; končni obvezni prehod na točnem kandidatu je uspešen.

Pred preklopom preverjena kopija
`indus-ure-recovery-20261118T124613Z.tar.gz` (210527216 B), SHA-256
`6cb645221a160c7ab9cb8d3575e9729f07df46fc40c88aeb063862103e086a4f`.
Potrjeni lokalni arhiv, Drive velikost/MD5/sveže branje, navodila ter oba
berljiva CSV (598 dogodkov, 415 vpisov ur). Kopija je označena kot točka
pred objavo. Obstoječa retencija in čiščenje nepripetih prilog sta uspešna;
pravila hrambe niso spremenjena.

Produkcijski Chromium je pri Štajerčevem vpisu »Razvodna omara« 3. 11.
potrdil urejljivo postavko in kilometre delavca, zaklenjene strankine in
skupne podatke ter zapiranje brez spremembe zapisa. Vizualno preverjen
mobilni prikaz, brez poslovnih zapisov ali JS napak; to ni test na fizičnem
telefonu. Dejansko shranjevanje obeh smeri je preverjeno v izolirani JSON
in PostgreSQL bazi. Vseh 115 potrjenih obračunskih zapisov (stranke ter
delavci v stanju archiving/confirmed/paid) je pred/po povsem enakih:
kontrolni odtis celotnih JSON zapisov `b7073784cf86b8d84de86518b5c524a1`.
Javni in lokalni health sta uspešna, storitev ter backup timer aktivna,
po ponovnem zagonu v pregledanem dnevniku ni opozoril Ure. Fakture in skupni
Nginx nista bila spreminjana. Koda in navodila so na `origin/main`.
Namestitev nespremenjenih odvisnosti je izpisala 9 moderate opozoril;
posodabljanje knjižnic ni del te objave.

### Obračun, hitri vpis in mesečni pogled (24. 11. 2026)

Izdaja `774ae5f` je samo kodna; povrnitev je na `9f18d17`, brez migracije
ali prepisovanja potrjenih obračunov. Predogled obračuna delavca ohrani
negativni saldo, »Vse odprto do danes« vključuje današnji datum. Bližnjica
»Vpiši ure za danes« iz opravila prenese stranko in povezavo z izvornim
projektom, ne pa časov, cen ali prilog. Preverjanje podvojenih vpisov ostane.
»Danes« v mesečnem pogledu postavi trenutni teden v tretjo od šestih vrstic;
ročno listanje ohrani klasični pregled celotnega izbranega meseca.

Pred objavo je bila preverjena kopija `indus-ure-recovery-20261124T130040Z.tar.gz`.
PostgreSQL: 39 preizkusov sveže baze, 1 obnove, 2 recovery/CSV in 4
nadgradnje/povrnitve. Brskalniški regresiji v Chromiumu in Firefoxu sta
vključevali ciljne ponovitve po uskladitvi testov z novim prikazom.
Produkcijski Chromium na širini 390 px je potrdil koledar, vidnost strank
na večdnevnih pasicah, hitri vpis in novi izbor obračuna; brez poslovnih
zapisov ali napak JS. Javni in lokalni health sta uspešna. Vseh 118
potrjenih obračunskih zapisov je imelo pred in po objavi enak kontrolni
odtis `946f1a61c4f1a7f544e34ae5d1d1799a`. Fakture niso bile spremenjene.

### Postopek

**Obseg objave:** celotni [deploy.ps1](scripts/deploy.ps1) poleg kode Ure namesti tudi konfiguracijo skupnega Nginxa, ga znova naloži, namesti časovnik za povzetke in redči stare izdaje. Če je dovoljena samo objava kode Ure, ne zaženi celotne skripte: pripravi preverjenega kandidata ter uporabi obstoječa strežniška koraka QA in preklopa iz točk 4–5, brez nameščanja skupne infrastrukture. Sprememba zgolj dokumentacije ne zahteva produkcijske objave.

1. Čisto commitano stanje, pregled diff-a in brez sprememb tujih projektov.
2. `npm test`, izolirani `npm run test:e2e` in `npm run test:e2e:firefox`.
3. `scripts/deploy.ps1 -IdentityFile <zasebni-kljuc>`: objava commita v Git,
   prenos arhiva in preverjanje SHA-256, priprava točno te izdaje.
4. `run-indus-ure-postgres-qa <revizija>` je obvezen tudi pri ročni objavi:
   ponovi strežniške teste, ustvari zasebne začasne baze/vlogo, preveri
   sočasne zapise dveh povezav in HTTP sej, vzporeden zapis zunanje skripte,
   nespremenjene vrstice, pravice prilog in dejanski recovery format.
   Obnovi dump in recovery kopijo, preveri zgoščene vrednosti vseh poslovnih
   tabel ter testne datoteke. Nadgradnjo preveri še na ločeni kopiji produkcije.
   Na tej kopiji preveri tudi branje in zapis s trenutno objavljeno kodo ter
   ponovni prehod na kandidata. Produkcijska baza pri tem ni cilj zapisovanja.
   Ob uspehu shrani root-owned dokaz za točno vsebino kandidata v
   `/var/lib/indus-ure/qa/<revizija>.*`. Začasne baze/vloga/datoteke se odstranijo.
5. `deploy-indus-ure` zahteva ustrezen dokaz in skladno vsebino kandidata,
   pred preklopom počaka na uspešen recovery backup, nato preklopi izdajo.
   Preveri systemd in HTTP health; neuspešen zagon vrne prejšnjo kodo.
6. Po objavi preveri prijavo, odpiranje opravila, prilogo in obračunski pogled
   v brskalniku brez spreminjanja poslovnih podatkov; preveri dnevnike.

PostgreSQL/restore prehoda ni mogoče izključiti s `SkipTests`. Brskalniški
testi so izolirani, ne ciljajo javne aplikacije. Produkcijski zapisni test
ali pošiljanje prave e-pošte zahtevata posebej določen varen testni primer.

## Obnova in povrnitev

### Berljivi izvozi v samodejni kopiji (19. 10. 2026)

Vsak zagon obstoječega `indus-ure-backup.service` (nočni in pred objavo)
v isti PostgreSQL transakciji kot dump izdela `dogodki.csv` in `vpisi-ur.csv`.
Oba sta v arhivu; manifest vsebuje število vrstic, velikost in SHA-256.
Po preverjenem nalaganju arhiva se posodobita tudi dve samostojni datoteki
v isti zasebni mapi Drive. ID in pravice ostanejo; dnevni CSV-ji se ne kopičijo.
Njuni namenski `appProperties.purpose` nista predmet redčenja recovery arhivov.
Vsak prenos se preveri s svežim branjem velikosti in MD5. Napaka CSV ustavi
backup pred čiščenjem in sproži obstoječe opozorilo; pri napaki generiranja
se prejšnja samostojna izvoza ne spreminjata. Prenosa dveh Drive datotek nista
atomarna: po prekinitvi primerjaj ID kopije in uporabi par iz istega arhiva.

CSV uporablja UTF-8 BOM, podpičje, dvojne narekovaje, decimalno vejico in
ohranjene večvrstične opise. Formuli podobno besedilo dobi varnostni apostrof.
Dogodki vsebujejo vse ohranjene skupne dogodke in stare koledarske vnose;
vpisi ur so ločeni po izvajalcu. Vključena sta arhiv in koš z oznako stanja.
Prazna številčna polja niso ničle. Vpisane ure so čas od–do, ne ponovni obračun
plače; ure za stranko so navedene enkrat na skupni dogodek. Priloge, celotna
zgodovina in potrjeni obračuni ostajajo v polnem recovery arhivu, ne v CSV.
Ročnih opomb ne vpisuj v avtomatski datoteki, ker ju naslednji backup zamenja.
Povrnitev kode na predhodno izdajo ustavi osveževanje CSV, že ustvarjeni
datoteki/arhivi ostanejo uporabni. Ni spremembe SQL sheme ali poslovnih podatkov.

Google koledar planiranja: pravila, nova dovoljenja, operativna vrsta,
začasna ustavitev in omejitve povrnitve so v `GOOGLE-PLANNING-CALENDAR.md`.
Stanje `indus_meta/planning_calendar_sync_v1` je ločeno od poslovnega CAS in
ni del sanitiziranega recovery izvoza; po obnovi se povezava ponovno potrdi.

- Recovery arhiv vsebuje `database.dump`, `sanitized-state.sql`, `media/`,
  `application/`, `app-config.json` (od 17. 9. 2026), `dogodki.csv` in
  `vpisi-ur.csv` (od 19. 10. 2026), `manifest.json` in generirani `RESTORE-INDUS-URE.txt`.
  Dump in očiščeni uporabniki/nastavitve uporabljajo isti izvoženi PG posnetek.
- Ohranita se poslovna baza in mediji; OAuth žetoni, gesla, seje, ICS žetoni
  in `/etc/indus-ure.env` so izključeni. Skrivnosti potrebujejo ločeno varno kopijo.
- Pred obnovo preveri SHA-256 arhiva, seznam datotek in manifest. Najprej
  obnovi v ločeno bazo/mapo, preveri število vrstic, reference in medijske hashe.
- Obnova v pravo bazo je destruktiven poseg: zahteva izrecno izbiro kopije,
  dodatni dump trenutnega stanja in ustavitev aplikacije ter zunanjih skript.
  Starega navodila za chmod 0644 ne uporabi: mapa 0700, datoteki 0600,
  umask 077; lastnik prek preusmeritve stdin (<) odpre dump za pg_restore
  in iz iste kopije sanitized-state.sql za psql -X -v ON_ERROR_STOP=1.
  Glej tudi DEPLOY-UBUNTU.md. Nikoli ne obnovi
  samo kode iz časa pred relacijsko migracijo nad novo poslovno bazo.
- Rollback na izdajo brez CAS varovala ponovno uvede tveganje sočasnih
  prepisov. Tak rollback je samo nadzorovan izhod v sili ob ustavljenih
  zapisovalcih; ni običajen način nadaljnje uporabe aplikacije.
- Po obnovi zamenjaj/povrni okoljske skrivnosti, po potrebi omogoči ozko LAN
  podporo, ponovno poveži Google, ustvari nove ICS povezave in preveri backup.

## Datoteke po brisanju

### Preizkus vsake kopije (2. 1. 2027)

- Redna in predobjavna kopija se pred prenosom dejansko obnovi. Potrebni so
  PostgreSQL 18 (strežnik in odjemalec), prostor v /var/tmp in uporabnik
  indus-ure. Preizkus bere lasten nov arhiv, ne izvaja priložene aplikacije in
  ne uporablja živega PostgreSQL. Začasen strežnik ima samo zasebno vtičnico.
  Preverijo se oba dela baze, reference in SHA-256 vseh datotek v manifestu.
  Ob napaki ni objave ali rotacije; preveri opozorilo in zadnji dober paket.
  Rezultat je v indus_backup_runs.data.restoreCheck. Zgodovina zaključenih
  izvajanj: leto dni, najmanj 400 zapisov in zadnji izid vsake vrste.
- Ob izpadu Driva ostane lokalna kopija indus-ure-local-only-<SHA256>.tar.gz
  v BACKUP_DIR. Pred uporabo primerjaj sha256sum z imenom. Nadomesti jo šele
  naslednji preverjeni lokalni paket. Po uspehu ostane v običajni rotaciji.
- Ročno brez Driva: sudo -u postgres /usr/local/sbin/indus-ure-local-dump.
  Samo baza, brez prilog, lahko vsebuje skrivnosti! Uporabi samo lokalno.
  Izoliran preizkus uvoza; ohrani zadnjih 7 novih preverjenih posnetkov.
  Starih ročnih kopij izven tega formata ne odstranjuj brez pregleda.
- Za samostojni zagon konzola ni pogoj. Obnovi še media in app-config.json,
  namesti odvisnosti po package-lock.json in zagotovi ločene poverilnice.
  V izolaciji preveri /api/health, prijavo, podatke in prenos znane priloge
  tudi po ponovnem zagonu. To je ločen test od preizkusa vsake kopije.

### Samodejna lokalna hramba recovery kopij (23. 9. 2026)

Po novi, lokalno in na Google Drive preverjeni kopiji se lokalno ohrani
zadnja kopija vsakega od zadnjih 7 koledarskih dni (Europe/Ljubljana) in
zadnje 3 označene kopije pred objavami. Prekrivanje šteje samo enkrat;
ob začetku obratovanja se vedno ohranijo vsaj 3 razpoložljive popolne kopije.
To ni trda omejitev velikosti arhivov. Nastavitvi v `/etc/indus-ure.env` sta
`BACKUP_LOCAL_RETENTION_DAYS=7` in `BACKUP_LOCAL_DEPLOYMENT_COPIES=3` (privzeto,
minimuma 7 in 3).

`deploy-indus-ure` po uspešnem pre-deploy backupu in pred preklopom kodo
kopije označi z `<archive>.deployment.json`. Ta vsebuje ime, SHA-256 in ciljno
izdajo, ne skrivnosti. Nova oznaka lahko do naslednjega uspešnega backupa
začasno poveča število zaščitenih kopij s 3 na 4. Takrat se presežna oznaka
odstrani skupaj z arhivom, razen če ga ohranja dnevno pravilo.

Čiščenje preveri SHA-256 vseh ohranjenih arhivov pred prvim brisanjem.
Dotakne se samo popolnih prepoznanih arhivov neposredno v `BACKUP_DIR`
ter njihovih kontrolnih datotek/oznak; ročne kopije, podmape, nepopolne
kopije in neznane datoteke ostanejo. Napačna kontrolna vsota, neveljavna
oznaka ali konflikt zaklepa ustavijo čiščenje in sprožijo ločeno opozorilo
čiščenja, ne razveljavijo že preverjene nove kopije. Dnevnik `indus_backup_runs.data.localRetention` vsebuje seznam
ohranjenih/odstranjenih kopij ter sproščene bajte.

Backup ima PostgreSQL advisory lock proti sočasnim zagonom, označevanje in
lokalno čiščenje pa skupni `.retention-lock`. Po nasilni prekinitvi lahko ta
mapa ostane: odstrani jo samo po preverjanju, da noben backup ali deploy
ne teče. Samodejnega nasilnega odstranjevanja zaklepa ni.

Za pregled brez brisanja uporabi `node scripts/backup-retention.js --inspect
<BACKUP_DIR>`; ločen nezaščiten ukaz za brisanje ne obstaja.
Stare preverjene kopije pred objavami se ob uvedbi lahko označijo z
`scripts/mark-backup-deployment.js --directory <BACKUP_DIR> --release <git-id>
--archive <točno-ime-arhiva>`. Tudi ta korak preveri SHA-256 in ničesar ne briše.

### Samodejno redčenje Google Drive kopij (23. 10. 2026)

Isti nočni backup (02:15–02:30 Europe/Ljubljana) po uspešni izdelavi in
preverjanju nove lokalne/oddaljene kopije ohrani **največ 7 popolnih kopij**:

- zadnjo kopijo za danes, včeraj in predvčeraj;
- po eno zadnjo kopijo iz vsakega od zadnjih 4 zaključenih tednov.

Tedni so ponedeljek–nedelja. Obdobja se določajo po lokalnem datumu Europe/Ljubljana, zato
prehod poletnega časa ne spremeni števila dnevnih kopij. To je periodična
rotacija 1–2–3 dni + 1–2–3–4 tedne, ne obljuba natančne starosti 7/14/28 dni
ob vsakem zagonu. Tretja tedenska kopija mora ostati, da lahko naslednji teden
postane četrta. Ob manjkajočem tednu je ta točka prazna. Ena datoteka lahko
pokriva dnevno in tedensko točko; zato je ob rednih zagonih v ponedeljek in
torek 6 paketov, ostale dni 7. Na začetku ali po izpadih
se ohranijo vsaj tri popolne kopije, če so na voljo. Datum v prihodnosti
ustavi celotno čiščenje, da napačna ura ne povzroči izgube podatkov.

Politika je `BACKUP_OFFSITE_RETENTION_MODE=daily3-weekly4-v1` (privzeto).
Stari `BACKUP_OFFSITE_RETENTION_DAYS` in `BACKUP_OFFSITE_DEPLOYMENT_COPIES`
se ne uporabljata več. **Dodatnih pred-objavnih kopij na Drivu ne hrani.**
Lokalno pravilo 7 dnevnih + 3 pred-objavne ostaja nespremenjeno.
Trajni izbris zahteva ločeno nastavitev `BACKUP_OFFSITE_DELETE_APPROVED=true`,
ki se omogoči samo po izrecnem dovoljenju lastnika. Brez nje je predogled
omogočen, dejansko čiščenje pa se ustavi z opozorilom. Splošna uporabnikova
preferenca `_Trash` ostaja veljavna za druge datoteke: premik v to mapo
ne sprosti prostora, zato je trajno brisanje kopij ločena izjema.
Lastnik je 23. 10. 2026 izrecno dovolil trajni izbris presežkov INDUS URE in
tedensko poravnavo pravila. To dovoljenje ne velja za Fakture ali druge datoteke.

Obravnava le lastne, aplikacijsko označene pare recovery arhiv + SHA-256
v namenski mapi. Nepopolne pare, ročne kopije, navodila in neznane datoteke
pusti nedotaknjene. Pred brisanjem preveri vse kontrolne datoteke in sveže
Drive metapodatke celotnega načrta. Napaka, spremenjen objekt ali neveljavna
zaščita ustavi čiščenje. Starega arhiva ne prenaša v celoti še enkrat:
lokalni SHA-256 in oddaljena velikost/MD5 sta preverjena ob nalaganju nove
kopije; pri starih preveri integriteto kontrolne datoteke in metapodatke.

Od 8. 10. 2026 primerjava namerno ignorira interno Drive polje `version`,
ki se lahko spremeni brez spremembe vsebine. Še vedno primerja ID, ime,
velikost, MD5, lastništvo, mapo, koš in aplikacijske/zaščitne oznake; pri
neujemanjih dnevnik navede spremenjena polja. Datum in velikost sama nista
dokaz integritete. Pred brisanjem se kandidati ponovno preverijo.

Izdelava kopije in čiščenje imata ločen rezultat: po uspešnem preverjanju
kopija ostane `status=success`, čiščenje pa ima `cleanupStatus=success`
ali `warning`, s podrobnostmi v `driveRetention` in `localRetention`.
Opozorilo `backup-cleanup-failed` (»Kopija je uspela; čiščenje kopij ni
uspelo«) aplikacijski nadzor prikaže in pošlje po že nastavljeni poti.
Neuspešno Drive čiščenje preskoči lokalno brisanje. Dejanska napaka izdelave,
nalaganja ali preverjanja nove kopije ostaja kritična `backup-failed` in
neuspešen izhod storitve. Prejšnjih neprebranih napak uspešen zagon ne briše.

Lokalne pred-objavne oznake obstoječih parov po preverjanju SHA-256 prepiše v zasebne Drive
`appProperties` arhiva (`deploymentRelease`, `deploymentSha256`). Objavni
postopek mora pred preklopom izdaje potrditi tudi to oddaljeno oznako za
točno zahtevano novo kopijo. Stare lokalne oznake lahko po novem preživijo
izbris oddaljenega para in ne smejo ustaviti naslednje kopije. Oddaljena
oznaka je evidenca izvora, ne izjema od največ sedmih arhivov. Obnova stare
kode tega pravila nima nujno; po rollbacku preveri politiko kopij. Stari
backup pred to spremembo lahko zahteva že izbrisane oddaljene pred-objavne
kopije; pri povrnitvi aplikacije je treba ohraniti novo backup orodje oziroma
ponovno uskladiti njegov postopek, ne slepo zagnati starega čiščenja.

Pregled brez sprememb (tudi brez zapisovanja Drive oznak):
`sudo node --env-file=/etc/indus-ure.env /opt/indus-ure/current/scripts/backup-indus-ure.js --inspect-retention`.
Samostojen nezaščiten ukaz za brisanje ne obstaja. Za dejansko čiščenje
zaženi običajni `indus-ure-backup.service`; ta najprej ustvari novo kopijo.
Drive čiščenje in označevanje uporabljata isti PostgreSQL advisory lock in
lokalni `.retention-lock`. Rezultat in delni napredek ob napaki sta zapisana
v `indus_backup_runs.data.driveRetention` (imena, sproščeni bajti, pravilo).
Po izrecnem dovoljenju in zgornji nastavitvi se arhivi trajno izbrišejo,
ne prestavijo v plačljiv koš. Rollback kode jih ne obnovi; ohranjene dnevne
in periodične kopije ostanejo na voljo. Berljiva `dogodki.csv` in
`vpisi-ur.csv` ter navodila za obnovo niso kandidati čiščenja.
Po brisanju se vsak izbrisani ID preveri z odgovorom Drive 404, ohranjeni
pari pa ponovno z velikostjo, MD5, lokacijo in lastništvom.

#### Preverjena objava in prvo čiščenje, 23. 10. 2026

Objavljena koda: `d879d4a` (prejšnja izdaja `d2079b6`). Pred preklopom je
uspela kopija `indus-ure-recovery-20261023T124044Z.tar.gz`. Nato sta bili
vključeni zgoraj navedeni nastavitvi za novo politiko in izrecno odobren
trajni izbris. Zasebna kopija prejšnjih nastavitev je ostala na strežniku
kot `/etc/indus-ure.env.before-weekly-retention-20261023` z dovoljenji 0600.

Redni servis je ustvaril in preveril novo kopijo
`indus-ure-recovery-20261023T124234Z.tar.gz`. Zaključil je ob 12:47:33 UTC
z `status=success`, `cleanupStatus=success` ter uspešnima Drive in lokalno
hrambo. Nova rutina je trajno odstranila 86 parov arhiv/kontrolna datoteka
in sprostila **10.881.349.996 bajtov**. Ohranila je sedem parov,
**1.420.643.370 bajtov**, z datumi 23., 22., 21., 18., 11. in 4. oktober
ter 27. september. Ponovni `--inspect-retention` je potrdil sedem
ohranjenih parov, nič kandidatov za izbris in tri izvzete datoteke.
Neodvisen pregled mape Drive je potrdil 17 datotek: sedem parov,
nespremenjena ID-ja obeh posodobljenih CSV-izvozov in navodila za obnovo.
Celotna mapa ob preverjanju: 1.421.143.039 bajtov.

Preverjanja: 345 uspešnih enotskih testov in en namensko preskočen;
končni celotni Chromium prehod 112/112; Firefox 19 uspešnih in en
preskočen test dotika; 32 PostgreSQL/API/restore/upgrade/rollback preverjanj.
Prvi Chromium prehod je imel en prehoden timeout pri javni Google prijavi
(111/112); sledilo je 9/9 ponovitev prijavnih testov in čist celotni
112/112 prehod, brez spremembe prijavne kode. Vzrok tega posameznega
timeouta ni dokazan. Rotacija kopij ima tudi 760-dnevno simulacijo,
preizkuse časovnega pasu, izpadov in varovalk pred izbrisom.

Produkcijski brskalniški preizkus je potrdil prijavo, odpiranje in zapiranje
obstoječega opravila brez spremembe njegovih podatkov, prilogo HTTP 200 in
obračunski pogled; brez poslovnih zapisov ali JavaScript napak. Storitev
je zdrava, brez opozoril v preverjenem intervalu. Časovnik ostaja vključen;
naslednji zagon ob preverjanju je 24. 10. ob 02:17:09 po lokalnem času.

### Mediji aplikacije

Brisanje metapodatkov je transakcijsko. `save()` po COMMIT ne briše fizične
datoteke: drug zapis jo lahko medtem znova uporabi. Običajno datoteko varuje
že content-addressed ključ; Undo dodatno zadrži potrebne metapodatke.
Po preverjeni recovery kopiji se izvede `scripts/media-cleanup.js`.
Čisti samo starejše od 24 ur, nepovezane datoteke s kanoničnim 64-hex
imenom v `media/objects` in `media/thumbnails`. Ne dotika se `.uploads`,
neznanih imen, simbolnih ali trdih povezav, drugih projektov ali Drive datotek.
Koš, zgodovina, Undo, čakajoča nalaganja in vse ostale shranjene reference
zaščitijo datoteko. Metapodatki zgodovinskih prilog se prav tako ohranijo.

Vsi spletni uploadi, ZIP izvoz/obnova in `PostgresStore.save()` uporabljajo
skupni advisory zaklep `indus-ure-media-lifecycle-v1`. GC poskusi izključni
zaklep (nikoli ne čaka), nato zaklene `storage_revision`, ponovno prebere
reference in preveri datoteke. Če poteka nalaganje/zapis, se čiščenje odloži
do naslednje kopije. Drugi recovery backupi so izključeni z obstoječim
`indus-ure-recovery-backup` zaklepom. Zunanji vzdrževalni zapisovalci morajo
uporabljati isti protokol ali ustavljeno aplikacijo in backup časovnik.
Obnova prilog iz recovery paketa uporablja isti vrstni red zaklepov in
poveča revizijo baze, da zastarel posnetek ne prepiše obnovitve.

GC zahteva svežo preverjeno lokalno in Drive kopijo ter oba CSV-izvoza.
Izid je v `indus_backup_runs.data.mediaCleanup` (candidates, removed,
freedBytes, skipped). Napaka čiščenja ne spremeni uspešne kopije v neuspešno,
ampak ustvari opozorilo. Prva kopija pred čiščenjem še vsebuje odstranjene
datoteke; manjša je naslednja. Fizični izbris ni povrnjen z rollbackom kode;
datoteke ostanejo v preverjeni predhodni kopiji do njene redne rotacije.

Pregled 7. 10. 2026: čiščenje koša/arhiva periodično odstrani metapodatke
nepreklicno izbrisanih dogodkov. Stare aplikacijsko upravljane Drive priloge
poskusi izbrisati pred izbrisom dogodka; ob napaki obdrži dogodek za ponovni
poskus. Zunanjih povezav ne briše. Splošnega iskanja osirotelih Drive datotek
ali fizičnih datotek `media/objects` in `media/thumbnails` takrat ni bilo. Zato take
datoteke ostajajo tudi v naslednjih celovitih recovery kopijah. Pred
uvedbo fizičnega čiščenja je potreben ločen, usklajen GC z zaščito vseh
referenc, zgodovine/Undo in nalaganj v teku; zgolj brisanje po ID dogodka
ni varno.

#### Objava TODO in avtomatskega GC, 24. 10. 2026

Produkcija: `0d8ee39`, prejšnja izdaja `d879d4a`. GitHub `origin/main`
vsebuje izvorno kodo. Pred preklopom je bila ustvarjena in preverjena kopija
`indus-ure-recovery-20261024T090302Z.tar.gz`. Urejeno:

- odstranjen samo gumb Odsotnost ob mesečnem naslovu;
- delavec v odsotnosti vidi svoje ime, ne izbire drugega delavca; šef ima izbiro;
- dnevna kljukica je aktivna tudi brez sprememb in takrat zapre pogled;
  med dejanskim shranjevanjem prepreči podvojeno oddajo; X ostane aktiven;
- enodnevna opravila brez ure se ročno razvrščajo zgoraj, večdnevna pa spodaj
  od krajših proti daljšim; mesečne povezane pasice ostanejo poravnane;
- vrstni red je skupen mesečnemu/dnevnemu pogledu in vsem udeležencem;
  kratek dotik ročaja odpre opravilo, pridržanje in vlečenje razvršča;
- zgoraj opisano samodejno fizično čiščenje lokalnih prilog.

Preverjanja na končni kodi: Windows 352 uspešnih enotskih testov + 1 namensko
preskočen; na strežniku 353/353; Chromium 114/114; Firefox 22 uspešnih + 2
preskočena testa, ki zahtevata Chromiumov dispatcher dotika. 36 dejanskih
PostgreSQL/API/restore/upgrade/rollback preverjanj. Nova testna primera
preverita tudi držani dotik in miško, ne le programskega klika. Prvi razvojni
prehod je odkril prestrezanje dotika z novim ročajem; popravljeno in ponovljeno
v celotnem prehodu. En prehoden Playwrightov »file data stream« error ni bil
ponovljen v čistem končnem prehodu; ne šteje kot uspešen prvi prehod.

Produkcijski preizkus: šef in Ibro, odsotnost, prazna dnevna kljukica,
odpiranje/zapiranje obstoječega opravila brez spremembe, priloga HTTP 200,
obračunski pogled; nič poslovnih zapisov in nič JS napak. Ponovljeno tudi
po GC. Storitev aktivna, backup timer vključen, brez opozoril v pregledanem
intervalu po objavi. Testi ne pomenijo preizkusa na fizičnem iPhonu.

Prvi novi backup `indus-ure-recovery-20261024T090419Z.tar.gz` je uspel z vsemi
preveritvami in `cleanupStatus=success`. GC je odstranil 26 starih
nepovezanih datotek, **9.245.135 bajtov**. Predhodni dry-run je pokazal iste
količine. Drive še naprej hrani sedem paketov po obstoječem pravilu.

Neodvisna kontrola po GC: 80 vrstic metapodatkov, 116 lokalnih poti;
114 datotek obstaja. **Dve manjkajoči poti sta stara težava iste fotografije**:
`objects/0d9cf0dde3c45dbc70955e3481836d2fa75c3807ad9ba514fe281dc5f9840bac.jpg`
in enako ime v `thumbnails/`. Metapodatki navajajo JPEG 998.155 bajtov,
ustvarjen 1. 9. 2026 ob 13:23:04 UTC. Trenutne reference so na opravilu
»Elektro omara Tržič - Montaža teren« in treh vpisih 1.–2. 9. 2026:
`a4f739d8-5e36-49fa-9adc-9427f7532104`,
`661ed8c5-a1c4-4e62-9c7d-e9c8b6726f20`,
`acfb2ddf-f018-4a0c-b652-c4ee289080ca`,
`57e76d14-e885-4f40-8343-1cccf3c1dc17`.
Obe poti manjkata tudi v kopiji **pred današnjo objavo** in v vseh lokalnih
recovery arhivih 18.–24. 10.; današnji GC ni vzrok. Povezave/metapodatki niso
odstranjeni. Za iskanje starejšega izvora je dodana ločena odprta točka v
Google TODO, objavljene stare točke pa so odstranjene. Starejših Drive
arhivov v tem posegu nismo prenašali ali pregledovali.


## Zagon in zataknjena lokalna shramba (27. 10. 2026)

Reproducirana napaka: prijavljen zagon je neomejeno čakal na IndexedDB.
Star odprt zavihek lahko blokira nadgradnjo baze; prejšnja koda ni obravnavala
`blocked`, ni zapirala povezav in ni imela roka. Zasebni zavihek te baze nima.
To reproducira prijavljen simptom, ni pa neposreden dokaz stanja konkretnega
telefona. Dodatno je omrežni rok prej zajel le glave in ne telesa odziva.

Popravek: blokiran ali neodziven lokalni cache ne ustavi spletnega zagona;
odpiranje/branje ima 3 s rok, zapis 30 s, povezave se zaprejo in zapis se
potrdi šele po uspešni transakciji. Ob prekinitvi se transakcija razveljavi.
API in prijavne možnosti imajo rok tudi za prenos telesa. Ob napaki je
prikazan ponovni poskus, skupno varovalo zagona pa se sproži po 30 s.
Neveljavna seja še vedno odpre prijavo. Omrežna napaka se ne obravnava kot
odjava. Ponovni poskus zgolj ponovno naloži stran; ne briše IndexedDB,
osnutkov, čakajočih vnosov, localStorage ali prijavnih piškotkov.

Diagnostika: preveri zasebni zavihek in običajni zavihek, brez brisanja
podatkov. Po objavi zapri/ponovno odpri ali osveži običajni zavihek, da naloži
novo kodo. Zastala lokalna baza lahko zahteva zaprtje drugih starih zavihkov.
V konzoli je `INDUS startup failed` z vrsto/statusom, brez vsebine podatkov.
Regresije so v `tests/e2e/startup-recovery.spec.cjs`; vključene so tudi v
Firefox prehod. SQL shema in poslovna pravila ostajajo enaka.

### Dokaz objave popravka zagona

27. 10. 2026 ob približno 18:19 CET je aktivna izdaja `fb35088`
(`fb3508805f48c5ccb3a018814629779e960dadb6`), predhodna `004229c`.
Commit je na `origin/main`. Zaščitena in preverjena predhodna kopija:
`indus-ure-recovery-20261027T171758Z.tar.gz`; backup service `Result=success`.
Objava je uporabila obstoječi `deploy-indus-ure` z veljavnim QA dokazilom.

Končna preverjanja: Windows 354 uspešnih + 1 namensko preskočen enotski test;
Linux celotni enotski prehod uspešen; PostgreSQL 34 fresh + 1 restore + 2
recovery + 4 upgrade/rollback preverjanja. Chromium 124/124, Firefox 31
uspešnih + 3 namensko preskočeni testi dotika, WebKit vseh 5 novih mobilnih
regresij. Prvi Windows enotski prehod je imel prehoden ECONNRESET v osebni
LAN-prijavi; ponovljeni celotni prehod je brez napake. Pred popravkom je
novi test resnično blokirane IndexedDB nadgradnje odpovedal na skritem #app;
po popravku uspe in potrdi ohranitev čakajočega lokalnega zapisa.

Produkcijski pregled: podpora se prijavi kot Bojan in Ibro v svežem
brskalniškem kontekstu širine 390 px; prvi prikaz in reload uspešna, brez
JS napak, nato odjava preverjevalnih sej. Poslovnih vnosov nismo ustvarjali.
Ure HTTPS 200, /fakture/ 303, oba lokalna health endpointa uspešna, Nginx in
obe aplikaciji aktivni; v pregledanem intervalu ni opozoril Ure. Testi so
avtomatizirani brskalniki, ne fizični uporabnikov telefon. Na telefonu je
za prevzem nove kode treba osvežiti ali ponovno odpreti običajni zavihek.

## TODO: prazniki, tedni in mobilni drsnik (29. 10. 2026)

- Mesečni koledar dobi levi stolpec ISO tednov (ponedeljek–nedelja, pravilno
  leto tedna ob novem letu). Pri poravnavi večdnevnih pasic se šteje samo
  sedem dejanskih dnevov, ne novi stolpec. Cel mesec se še vedno prilagodi
  širini in višini; kliki in premiki dogodkov uporabljajo iste dnevne tarče.
- `calendar-dates.js` označi rdeče številke slovenskih zakonsko dela prostih
  praznikov, tudi v sosednjem mesecu. Velika noč/ponedeljek in binkošti se
  izračunajo za prikazano leto. Spominski prazniki, ki niso dela prosti, niso
  rdeči; praznik se ne prestavi na ponedeljek. Ime praznika je v naslovu in
  dostopnostni oznaki datuma. Vir preverjen 29. 10. 2026:
  https://www.gov.si/teme/drzavni-prazniki-in-dela-prosti-dnevi/.
- Na napravah z dotikom urejevalnik uporabi stabilno višino `100svh`, ki se
  med skrivanjem brskalniških vrstic ne razteguje. VisualViewport ga še vedno
  zmanjša za tipkovnico/povečavo. Odstranjeno je zunanje obrezovanje dialoga;
  drsi in obrezuje samo notranja površina. Glava ostane zunaj drsnika.
  Brez prisilnih GPU plasti, časovnih repaint trikov ali spremembe podatkov.
  To je preverjen popravek postavitve, ne dokaz odprave prikazane iOS napake:
  fizičnega iPhona nimamo, izginjanja ploščic tudi pred popravkom v namiznem
  WebKitu nismo reproducirali. V TODO mora ostati potrditev uporabnika po
  osvežitvi in drsenju na njegovem telefonu.
- HTTP testni odjemalec ne uporablja skupnega keep-alive sklada za kratkožive
  strežnike; prehoden `ECONNRESET` v preizkusu LAN gesel je nastopil tudi pred
  tem posegom. To ne spreminja produkcijskega HTTP strežnika ali prijave.

Ni spremembe sheme, obračuna, pravic, poslovnih podatkov ali formata osnutkov.
Povrnitev samo te izdaje na predhodni `fb35088` je mogoča z običajnim postopkom
objave in varnostno kopijo; baze se zaradi tega popravka ne obnavlja.
Ločena prijava neskončnega nalaganja v Firefoxu Android ni s tem označena kot
rešena. 29. 10. ob 08:27 UTC so javni HTTP in lokalni health uspeli, storitve
so bile aktivne brez opozoril, sveže Bojanove testne seje pa so se zagnale.
Uporabnik je naknadno poročal o zastoju tudi v zasebnem zavihku; potrebujemo
rezultat `/api/health` in sliko mesta zastoja na konkretni napravi. Podatkov
brskalnika, čakajočih zapisov in osnutkov ne briši kot diagnostični korak.

### Dokaz objave 29. 10. 2026

Aktivna izdaja `6ce16af` (`6ce16afdec0f6bcefb91fc79e726d3bd86649224`) je
objavljena na `origin/main`; prejšnja izdaja je `fb35088`. SHA-256 prenesenega
arhiva: `bcd07860e7b7424f6dfd70033b4e90eb7b1200bfea535d07e2ef83a5d2b75a16`.
Pred preklopom je wrapper uspešno preveril in zaščitil kopijo
`indus-ure-recovery-20261029T084658Z.tar.gz`; backup service `Result=success`.

Preverjanja: Windows 357 uspešnih + 1 namensko preskočen enotski/API test,
Linux 358/358; PostgreSQL 34 fresh + 1 restore + 2 recovery + 4
upgrade/rollback preverjanja. Celotni Chromium 127/127, Firefox 33 uspešnih
+ 3 namensko preskočeni testi dotika, dodatni mobilni Firefox test 1/1,
WebKit 6/6 (koledar, drsnik, tipkovnica, dolgi opisi, osnutek in shranjevanje).
Prvi enotski prehod je ponovil `ECONNRESET` iz zgornje opombe; po izolaciji
HTTP povezav sta celoten prehod in še samostojen ponovni LAN preizkus uspela.
Prvi Chromium prehod je bil med ustavljanjem ločenega testnega procesa
prekinjen; nato je ponovljen celotni prehod uspešno zaključil vseh 127 testov.

Produkcijski preizkus: Firefox/Bojan in WebKit/Ibro pri 390 px potrdita
šest ISO tednov, praznično barvo in dosegljivost polj vse do spodnjega gumba
obrazca. Odpiranje obstoječega opravila in zaprtje ga ne spremenita; priloga
vrne 200, obračunski pogled je viden. Sveža prijava in reload z vključenim
service workerjem uspeta v Chromiumu, Firefoxu in WebKitu; izmerjeni zagoni
171–401 ms v lokalnem testnem okolju. Brez JS napak in brez poslovnih
zapisov; začasne preverjevalne seje so odjavljene. To niso fizične naprave.
Ure HTTPS 200, lokalni health uspešen, Nginx/PG/Ure/Fakture aktivni,
Fakture HTTPS 303; po preklopu ni opozoril Ure v pregledanem intervalu.

Google TODO je po objavi prebran s svežo revizijo in nato preverjeno urejen:
zaključeni koledarski točki sta odstranjeni. Izvorno besedilo o Safariju in
slika ostaneta s pripisom, da čakamo potrditev fizičnega iPhona. Ločeno je
zabeležen še nerešen Firefox Android zastoj. Nobene od teh dveh prijav
ne štejemo kot potrjeno zaključeno samo na podlagi namiznega testiranja.

## Urejanje postavke iz obračuna delavca (30. 10. 2026)

Potrjen vzrok: `openBillingDayTimeline()` je pri kliku na dan tujega delavca
poklical `setWorkContext(worker:...)`. To je trajno zapisalo delavski pogled
v localStorage in skrilo šefovska polja, tudi postavko posameznega vpisa.
Na produkcijskem Štajerčevem vpisu 30. 10. je brskalnik pred popravkom
potrdil oba simptoma; vpis je ostal nespremenjen.

Odpiranje dneva zdaj ohrani šefovski pogled in uporabi samo začasni filter
izvajalca v časovnici. Filter sledi prejšnjemu/naslednjemu dnevu ter vrnitvi
iz urejevalnika; izbira vseh/posameznih izvajalcev v tem pogledu ne prepiše
filtra mesečnega koledarja. Ob zaprtju se začasni filter odstrani.
Obstoječe pravice API, zaklenjeni obračuni in privzete postavke so nespremenjeni.
Že shranjenega uporabnikovega delavskega pogleda ne preklapljamo samodejno,
ker je lahko namerno izbran; uporabnik enkrat izbere Šef.

Regresija `payroll-entry-rate.spec.cjs` preverja mobilno/namizno pot iz
obračuna, navigacijo dni in filter, spremembo 25 na 30,75 in nato 0 EUR/h,
API readback, nespremenjeno privzeto postavko 25 EUR/h, vrnitev in reload.
Vključena je v Chromium in Firefox prehod. Ni migracije baze; povrnitev je
običajni preklop prejšnje kode brez obnove poslovnih podatkov.

Objava: `5ecfbf3` (`5ecfbf341922b92b3f9c426bc8dbdabaf5cb8060`), predhodna
`6ce16af`; izvorna koda na `origin/main`. Pred preklopom preverjena kopija
`indus-ure-recovery-20261030T062335Z.tar.gz`, backup `Result=success`.
Prehodi: Windows 357 uspešnih + 1 namensko preskočen test, Linux 358/358;
Chromium 129/129, Firefox 35 uspešnih + 3 namensko preskočeni testi dotika,
še ponovitev obeh novih Firefox regresij na končnem commitu. PostgreSQL
34 fresh + 1 restore + 2 recovery/CSV + 4 produkcijski clone/rollback.

Produkcijski brskalnik je dvakrat potrdil šefovski kontekst, vidno/omogočeno
postavko in vrnitev v obračun za Štajerca 30. 10.; celotni poslovni zapis
pred/po je identičen. Pri preverjanju je treba počakati na pridobljen zaklep,
ne samo na prvo izrisano lupino obrazca. Produkcijske postavke niso bile
spreminjane; dejanski zapis 30,75 in 0 EUR/h je preverjen v izolirani bazi.
Splošni smoke: odpiranje/zaprtje opravila brez spremembe, priloga HTTP 200,
obračun viden, brez JS napak. Ure HTTPS 200, Fakture HTTPS 303,
Ure/Nginx/PostgreSQL/Fakture aktivni. Fakture in njuna infrastruktura nista
bili spreminjani. Začetni lokalni neuspeh testa je bil zagon testnega
strežnika; nato sta bili popravljeni priprava novega testnega delavca in
testna kilometrina (potrditev 0 km ni del tega scenarija). Končni prehodi
so uspešni; dodatnega posega v izračun ali pravice ni bilo.

## Privzeta postavka pri preklopu ustvarjanja (30. 10. 2026)

Potrjena druga napaka: novo planirano opravilo je v skritem polju hranilo
privzeto postavko aktivnega delavca (Bojan 25 EUR/h). Po izbiri Štajerca
in preklopu na Vpis ur je osnutek to številko prenesel kot izrecno postavko,
namesto da bi prevzel njegovih 15 EUR/h. Regresijski brskalniški test je na
prejšnji kodi ponovil 25 namesto 15.

Osnutek zdaj hrani izvor postavke (samodejna/ročna in pripadajoči delavec).
Samodejna postavka se ob prehodu ali obnovi osnutka določi za dejansko
izbranega izvajalca. Ročna postavka, tudi 0, ostane pri istem izvajalcu;
zamenjava izvajalca uporabi njegove privzete nastavitve. Pri starih osnutkih
planiranja brez podatka o izvoru se skrita postavka obravnava kot privzeta.
Prazen/null vhod ni ničelna postavka. Obstoječi shranjeni vpisi, nastavitve
delavcev, obračunske formule in pravice se ne spreminjajo.

Regresija preverja preklop opravilo–ure, zamenjavo delavca, ročni 17,50 in
0 EUR/h, osvežitev z obnovo osnutka, dejanski zapis 15 EUR/h in API readback,
stari osnutek ter izbiro iz več načrtovanih izvajalcev. Teče na namizni in
mobilni širini v Chromiumu in Firefoxu. Nova polja so samo metapodatki
odjemalčevega osnutka; brez migracije baze. Povrnitev je kodna na `5ecfbf3`;
stara koda novih metapodatkov ne uporabi in lahko ponovno povzroči napako.

Lokalni kandidat `4d269ce`: Windows 357 uspešnih + 1 namensko preskočen
enotski/API test, Chromium 131/131, Firefox 37 uspešnih + 3 namensko
preskočeni testi dotika. Začetna regresija pred popravkom je pravilno padla
pri 25 namesto 15; med pripravo je bil prilagojen še test, ki je poskušal
izpolniti onemogočen, samodejni končni datum enodnevnega vpisa.
Produkcijski bralni pregled na `5ecfbf3` je napako ponovil: Bojanova
privzeta 25, Štajerčeva 15, nov obrazec po preklopu 25. Obstoječi testni
vpis je pred/po identičen; brez poslovnih zapisov in JS napak.
Prvotni push je varnostni nadzor ustavil do izrecnega dovoljenja. Uporabnik
je nato 30. 10. 2026 odobril kopijo in objavo tega popravka, brez spreminjanja
obstoječega testnega vpisa ali kilometrov.

Objavljeno kot `4d269ce` (`4d269cecfda1e31e93092073f003dd3a738ba32f`),
prejšnja izdaja `5ecfbf3`; koda je na `origin/main`. Strežniški prehod:
358/358 testov, PostgreSQL 34 fresh + 1 restore + 2 recovery/CSV + 4
production-clone/rollback. Obstoječi zneski in postavke v kopiji so enaki.
Arhiv kandidata SHA-256:
`29a75ec6b5cecfcb0d5dbccc106d91ab8862210a5c02e7883b94ee8e430627d9`.

Pred preklopom uspešno preverjena recovery kopija
`indus-ure-recovery-20261030T085038Z.tar.gz` (204426245 B), SHA-256
`46c98ea8f69589e0b5acd0cd9252582b9b6b7075792b6b3e8824e8ab661fe318`.
Potrjeni lokalni arhiv, Drive velikost/MD5/sveže branje, navodila in oba
berljiva CSV (582 dogodkov, 380 vpisov ur). Obstoječa retencija in media GC
sta zaključena uspešno; nastavitev hrambe v tej objavi nismo spreminjali.

Produkcijski brskalnik na mobilni širini je po objavi potrdil 15 EUR/h
za Štajerca po poti novo opravilo → izberi Štajerca → Vpis ur. Njegov
obstoječi testni vpis s 25 EUR/h je pred/po identičen. Splošni bralni smoke:
obstoječe opravilo se odpre/zapre nespremenjeno, priloga HTTP 200, obračun
viden, brez poslovnih zapisov ali JS napak. Vizualno preverjen posnetek polja
15 EUR/h; to ni preizkus na fizičnem telefonu. Skripta je v lokalnem prostoru
`tmp/rate-origin-production-20261030.cjs`.
Ure HTTPS 200, Fakture HTTPS 303, vse štiri storitve aktivne, backup timer
vključen; v pregledanem intervalu ni opozoril Ure. Fakture niso spremenjene.
Namestitev je ponovila opozorilo o dveh moderate ranljivostih obstoječih
odvisnosti; njihove različice niso del tega popravka in niso bile spremenjene.
