# INDUS Ure – rast, hramba in odpornost na 15 let uporabe

**Stanje 24. 12. 2026.** V obsegu so Ure, vključno s spletnim odjemalcem, PostgreSQL, lokalnimi mediji, sinhronizacijo in obnovo. Brez Faktur. Spremembe iz tega pregleda so v razvojni kopiji, ne v produkciji. Produkcijski pregled je bil samo bralen; številke so agregati. Ni bilo spreminjanja obračunov, odstranitve prilog ali rotacije kopij.

## Kaj zahteva odločitev najprej

1. **Manjkata en izvirnik in en predogled.** Pred objavo preveriti identiteto, poiskati ustrezen izvod v starejšem paketu in ga potrditi po vsebini. Če izvoda ni, ostane odločitev o dokumentirani izjemi. Ne izklopiti nadzora za preostale priloge.
2. **Največja nevarnost za prostor je množenje videov s polnimi kopijami**, zlasti če rotacija preneha delati. Spremljati zadnjo uspešno rotacijo in dejansko obnovljivost, ne le zelene prenose.
3. **Po 12 mesecih se še ni iztekel noben arhivski dogodek.** Zdaj je pravi čas za simulacijo na kopiji s premaknjeno uro in preverjanje ponovnega odprtja po izbrisu izvornih dogodkov. Obračunov ne obravnavati kot začasne podatke.

## Izmerjeno stanje

MB/GB so decimalni. Meritve so zaporedni odčitki, ne zamrznjen posnetek celotnega strežnika. Uporabljen je bil tudi [ponovljiv SQL-pregled](../scripts/storage-health.sql) v transakciji samo za branje.

| Področje | Izmerjeno | Pomen |
| --- | ---: | --- |
| Baza / disk | 118,04 MB / 24,56 GB prostih od 53,16 GB | Baza vključuje indekse, rezerviran prostor in stare verzije; isti disk uporabljajo tudi druge storitve. |
| Dogodki / dodelitve | 749 / 783 | 314 arhiviranih; 122 v košu; 0 čez 12 mesecev arhiva, 0 čez 30 dni koša. |
| Potrjevanje | 23 evidenc obračunov delavcev, 140 evidenc obračunov strank | Število evidenc ni isto kot število dokončno potrjenih izplačil. |
| Vsebina dogodkov | 2.207.100 B JSON; dodatno 378.883 B dodelitev | Dejavnost 563.202 B + prejšnje različice 562.613 B = 51 % JSON dogodkov; 5.026 dejanj, največ 153 na dogodek. |
| Prijave | 93 sej, 89 poteklih več kot en dan | Najstarejša zaznana potekla že septembra. 0 poskusov dostopa starejših od 180 dni. |
| Dnevnik in pošiljanje | 38.366 revizijskih dogodkov, 77 zapisov povzetkov, 258 zagonov kopije | Že danes je vrstic revizije več kot konfiguriranih 10.000 za omejene prikaze/JSON. Število v bazi se omejuje drugače. |
| Večji deli skupnega stanja | potrdila ustvarjanja 252 kB, Undo 238 kB, uvozi ICS 133 kB, popravki obračunov 88 kB | Majhni danes, pomembni zaradi pogostega branja/zapisovanja celotne strukture. |
| Proces aplikacije | 228,49 MB; zabeležen vrh 391,11 MB | Odčitek storitve po približno uri delovanja, ne profil JS kopice in ne dokaz puščanja. |
| Priloge | 119 zapisov, 218,36 MB po bazi | 114 slik 62,70 MB, 4 videi 155,54 MB, 1 PDF 0,12 MB. Največji izvirnik 71,84 MB. |
| Dejanske datoteke | izvirniki 217,37 MB, predogledi 1,51 MB | Pri primerjavi poti in velikosti: 1 manjkajoč izvirnik, 1 manjkajoč predogled, 0 odstopanj velikosti obstoječih izvirnikov. To ni popoln ponovni izračun hashov. |
| Mape | lokalne kopije 1,79 GB; izdaje aplikacije 1,40 GB | Izmerjeni imeniki niso celoten disk. |
| Zadnja uspešna kopija | 224.517.999 B; Drive 7 paketov / 1,534 GB, lokalno 8 / 1,776 GB | Po zapisu zadnjega zagona 24. 12. ob 01:25 UTC. Ne gre za nov pregled celotnega Driva, starih različic ali njegove kvote. |

Fizična velikost tabele dogodkov z indeksi je bila okoli 50 MB. To ni 50 MB živega JSON in ni razlog za prisilno krčenje. Statistika PostgreSQL je npr. ocenjevala 1.213 živih vrstic za 749 preštetih. Pri spremljanju rasti primerjaj dejanski COUNT, bajte vsebine, fizične bajte in zadnji autovacuum ločeno.

Predhodni lokalni preizkus obnove 14. 12. je zaznal manjkajočo sliko velikosti 998.155 B tudi pri preverjenih starejših kopijah. Sedanja razlika velikosti je enaka. To je močan indic, ne dokaz identitete. Najprej primerjati identifikator in hash v ločeni obnovi, iskati tudi pred 5. 12. in na izvorni napravi. Ne popravljati s prazno datoteko ali odstranitvijo reference.

## Kaj pomeni 15 let

V polnih mesecih avgust–november je ostalo 194, 70, 118 in 136 novo ustvarjenih dodelitev. Pri povprečju 129,5 na mesec je v 180 mesecih dodatnih 23.310 dodelitev, skupaj okrog 24.000 brez odstranjevanja. To ni 24.000 različnih dogodkov. Pri 10 % trajno neporavnanih bi samo ta delež dodal 2.331 dodelitev, tudi če bi čiščenje preostalih delovalo brezhibno.

Velikosti danes še evidentiranih izvirnikov po mesecu nastanka (MB): julij 27,11; avgust 151,03; september 8,58; oktober 11,16; november 3,17; december do odčitka 17,31. To so preživeli zapisi, ne promet vseh prenosov. Vzorec je kratek in vsebuje izrazito konico. Projekcije so scenariji, ne napovedi.

| Scenarij brez izteka prilog | MB/mesec | Dodatek v enem paketu po 15 letih | Drive × 7 | Strežnik: izvirnik + 8 kopij |
| --- | ---: | ---: | ---: | ---: |
| September–november | 7,64 | 1,37 GB | 9,62 GB | 12,37 GB |
| Avgust–november | 43,49 | 7,83 GB | 54,79 GB | 70,45 GB |
| Miren mesec + 1 dodaten video po 71,84 MB | 79,48 | 14,31 GB | 100,15 GB | 128,76 GB |

Račun: mesečno povečanje × 180 × število izvodov. To so **dodatni** bajti prilog, približek za že stisnjene medije, ne velikost celotnih paketov. Ne prišteva rasti baze, predogledov, drugih aplikacij, prostora za začasno sestavljanje in obnovo. Lokalnih 8 je izmerjeno stanje, ne omejitev. Privzeto je lokalno 7 dnevnih in 3 predobjavne kopije z možnim prekrivanjem, Drive 3 dnevne in 4 zaključeni tedni.

- Ob srednjem scenariju brez izteka bi današnji prosti prostor zadoščal za okoli 63 mesecev, ob dodatnem videu približno 34. Začasne datoteke in druge storitve lahko to občutno skrajšajo.
- Če bi vse nove priloge takoj pripadale potrjenim dogodkom in bi po letu res izginile, bi srednji scenarij pomenil približno 522 MB izvirnikov v drsečem letu. Prištej čas do potrditve, zadnjo referenco, zamik čiščenja in zadržane stare kopije. Za odprta opravila takšna zgornja meja ne obstaja.
- **Izpad rotacije:** že en dodaten neodstranjen polni paket 224,52 MB na dan bi porabil 24,56 GB v približno 109 dneh, če se velikost ne spremeni. Od julija je bilo 258 zagonov (253 uspešnih, 5 neuspešnih), nekateri večkrat dnevno. Število dni ni garancija razpoložljivosti. Neuspešna oddaljena rotacija namensko zadrži tudi lokalne kopije.

## Lokalne spremembe, ki ne spreminjajo poslovne politike

### Zgodovina in zmogljivost

- [Strežnik](../outputs/server.js) sestavi indekse dodelitev, zaklepov obračunov in odprtih popravkov enkrat na seznam. Koš in običajni seznam ne vračata prejšnjih različic in dejavnosti za vsak dogodek. [PostgreSQL](../outputs/postgres-store.js) pri prikaznih poizvedbah odstrani ti polji že v SQL. Okrnjeni posnetek ni veljaven vir za shranjevanje. Podrobni klic za eno opravilo ostaja združljiv.
- [Obrazec](../outputs/editor/task-form.js) naloži zgodovino šele ob odprtju razdelka. GET /api/todos/:id/history je samo za šefa, prikaže 20 dejanj na stran, na prvi strani še shranjene različice. Čas spremembe preverja pred naslednjo stranjo; zakasnel odgovor ne sme prepisati drugega odprtega opravila. Strani se ne kopičijo v seznamu ali osnutku. Ni krajšanja stare zgodovine.
- [Prijave](../outputs/auth-maintenance.js): ob zagonu in nato vsakih 10 minut največ 1.000 poteklih sej in 1.000 poskusov dostopa starejših od obstoječih 180 dni. Preskok zaklenjenih vrstic, brez spremembe uporabnikovega Undo ali revizije poslovnih podatkov. Vsako minuto odstranitev poteklih zaklepov, začasnih povezav za prenos, predaj, OAuth stanj in neaktivnih omejitev poskusov. Tudi če ni novih obiskov.
- [Spletni odjemalec](../outputs/index.html): ne prepisuje nespremenjenega offline posnetka ob praznem preverjanju. Preverjanje stanja vrste bere po zapisih brez hrambe vseh datotek hkrati. Fotografije so izločene pred serializacijo posnetka; vrsta neshranjenih datotek ostane ločena. Sprostitev opravila za predogled PDF tudi po neuspešnem odpiranju. [Service worker](../outputs/service-worker.js) omeji ključe na znane vire in različice, ne kopiči poljubnih parametrov niti napak ali preusmeritev.

Ponovljiv preizkus: `node --expose-gc scripts/measure-todo-growth.js --long`, nato ločeno `node --expose-gc scripts/measure-todo-growth.js --soak`. Node 22.14, Windows, umetni podatki (75 % arhiviranih dodelitev, sedem dejanj, ena različica, skupinski obračuni). Mediana treh meritev po ogrevanju. Bajti so nekomprimiran JSON.

| Vrstice | Prej (ms) | Po (ms) | Prej → po (MB) |
| ---: | ---: | ---: | ---: |
| 500 | 35,8 | 2,3 | 0,77 → 0,34 |
| 1.000 | 174,1 | 5,9 | 1,55 → 0,68 |
| 2.000 | 567,1 | 9,4 | 3,10 → 1,36 |
| 4.000 | 2.695,2 | 14,0 | 6,20 → 2,72 |
| 24.000 | ni merjeno | 84,0 | po 16,40 |

Pri 500–4.000 vrsticah je kontrolni povzetek ostalih polj enak. Meri le pripravo seznama za šefa, **ne** branja baze, normalizacije, prenosa ali izrisa. Pri 250 stalnih vrsticah v ločenem procesu po prisilnem GC: po 12 ponovitvah 21,349 MB, po 600 21,397 MB, po 1.200 21,398 MB. Ni trenda stalnega povečevanja v tej poti. Ne izključuje puščanja zunaj JS kopice, pri več sočasnih zahtevah, na telefonu ali pri dolgotrajnem delu s slikami.

### Življenjska doba dogodkov in prilog

1. **Aktivno opravilo ali odprt obračun** nima roka zgolj zaradi datuma na koledarju. [Pravila arhiva](../outputs/settlement-service.js) izločijo iz brisanja mešane dodelitve, tekoče popravke, vrnjene/zamenjane potrditve in napačnega delavca. Preveri se celoten skupni dogodek (vse dodelitve, ne organizacijska mapa). Za delo morajo biti izpolnjene pripadajoče potrditve; material/opomba upošteva ustrezen obračun stranke, malica ipd. ustrezen obračun delavca. Pri starem zapisu brez confirmedAt se za starost opira na archivedAt.
2. **Arhiv**: trenutno 12 koledarskih mesecev od arhiviranja, preveri tudi čas obstoječe potrditve, če je zapisan. Pravilen konec meseca npr. pri 31. marcu. **Koš**: ločena pot, privzeto 30 dni; dodatno varovalo pred odstranitvijo poravnanih dogodkov in odprtih popravkov. Preverjanje pred samim izbrisom. Obstoječa periodika arhiva/koša enkrat na 24 ur ob delujočem monitorju, po napaki ponovni poskus; poleg dnevnika še operativno opozorilo. Nepotrjene poslovne evidence in zunanji dokumenti niso predmet splošnega čiščenja.
3. **Zadnja referenca**: ista datoteka lahko služi več dogodkom, izvirniku urejene slike, prejšnji različici, Undo, finančnemu zapisu ali še veljavnemu dovoljenju za prenos. Navaden začasni prenos privzeto 12 ur, izbrane priloge osnutkov in čakajočih vpisov 14 dni. Ločeni prenosi po kosih imajo lastno obnavljanje, omejitve količine in periodično preverjanje po inicializaciji. Izbris dogodka ne pomeni neposrednega izbrisa datoteke.
4. **Fizične datoteke**: [vzdrževanje medijev](../scripts/media-cleanup.js) preveri reference v osmih tabelah zaporedno, pod zaklepom piscev. Upošteva 24-urno varnostno dobo datoteke, ne 24 ur od trenutka izgube reference. Odstranjuje samo prepoznane datoteke v upravljanih mapah in ponovno preverja stanje. Neznana imena, povezave in začasni ostanki po padcu procesa niso splošno varni za izbris.
5. **Kopija**: [izvoz](../scripts/backup-indus-ure.js) prebere seznam pričakovanih prilog v istem posnetku PostgreSQL kot dump, očiščeno stanje in CSV. Preveri pripravljene datoteke: prisotnost, velikost in SHA-256 izvirnika, kjer je identifikator hash; za predogled prisotnost in nepraznost. Izpis poti arhiva se preverja sproti brez nekdanje meje 16 MiB. Pozna napaka programa tar ostane napaka. Uspešen prenos ne pomeni uspešne obnove.
6. **Neujemanje**: [stanje kopij](../outputs/backup-status.js) loči uspeh prenosa od opozorila o vsebini. Samodejni fizični izbris odvečnih medijev je ob neujemanju preskočen za **celotno** zbirko. Stara napaka bi po objavi tako lahko trajno blokirala čiščenje. Dnevno čiščenje vrstic arhiva in rotacija starih paketov sta ločena procesa; novo opozorilo ju ne ustavi. Stare kopije brez novega polja niso dokaz, da je bil pregled opravljen. V primeru izjeme predhodno potrditi ohranitev zadnjega dobrega izvoda. Preverjanje po tabeli prilog ne odkrije nujno sklica iz dogodka na manjkajočo vrstico te tabele.

## Odprta mesta za kopičenje

Spodnja tveganja pomenijo, da v pregledani poti ni splošne zgornje meje ali da je ta odvisna od uspešnega vzdrževanja. Niso trditev, da je že nastala škoda.

| Pot | Kaj lahko narašča ali obtiči | Naslednji ukrep za pregled |
| --- | --- | --- |
| Nepotrjeno, nedokončano, ponovno odprto | Datum je lahko star več let, vendar ni dokaz poravnave. Že ena neporavnana dodelitev lahko drži vse ostale in skupne priponke. | Četrtletni pregled po razlogih: manjka obračun delavca/stranke, stanje ni skladno, čaka popravek, zunanji vir nedosegljiv. Brez avtomatske potrditve. |
| Potrjeni dokumenti, plačila, popravki, uvozi | Ostanejo tudi po izbrisu izvornega dogodka. Preveriti, ali ostanejo podatki za ponoven prikaz, izvoz in kasnejše popravke. | Samostojen nespremenljiv posnetek obračuna; pred iztekom dokaz reprodukcije brez vira. Če vira ni, naknadna sprememba kot ločen popravek, ne tiho ponovno odprtje. |
| Zgodovina in Undo | Dejavnost raste brez omejitve vse do izteka opravila. Stran 20 omeji prenos, strežnik še prebere JSON enega opravila. Privzeto 12 različic in 20 Undo dejanj ne omeji bajtov velikega dejanja; ti sklici lahko zadržijo medije. | Tabela z indeksom po opravilu in zaporedju, ločeno merjenje bajtov in starosti. Nastavitev meje šele po potrditvi izvoznega/arhivskega pravila. |
| Posnetek baze in UI | Veliko mutacij še uporablja celotno stanje in primerjavo prejšnjih vrednosti. Bralni seznam je manjši, a 16,4 MB za testnih 24.000 vrstic ostaja preveč za privzeto odpiranje na telefonu. | Prenos aktivnega obdobja in odprtih, ločena zgodovina z iskanjem po strežniku, manjši transakcijski zapisi s preverjanjem revizij. Ohrani offline obnašanje in pravice. |
| Odvečni metapodatki prilog | Normalizacija PostgreSQL lahko odstrani poteklo dovoljenje in nereferencirano prilogo samo iz pomnilnika. Ob praznem dnevu poznejši pregled ne vidi več razlike za zapis. Do naslednjega zapisa ali migracije lahko tabela s tem še drži datoteko. | Namenski pogojni prehod pod zaklepom po ID-jih, ne shranjevanje celega normaliziranega stanja iz GET. Pred izvedbo poročati o vrsticah brez poslovne reference in času zadnje uporabe. |
| Začasni ostanki | Po nasilni prekinitvi so možni stari .source, .part, .tmp, .working-*, oznake zaklepa; ne gre za isto kot nadaljevalni prenos .upload-parts. Arhiviranje aplikacije in stare izdaje obravnavati ločeno. | Izpis starosti, lastnika, bajtov in aktivne najemne pravice. Samo prepoznane ostanke brez aktivnega lastnika premakniti v časovno omejeno karanteno po potrditvi. |
| Koledar | [Google sinhronizacija](../outputs/google-planning-calendar.js) pusti oznake izbrisanih povezav z ID-jem in generacijo, tudi po lokalnem izbrisu. | Šteti aktivne in izbrisane povezave. Stisniti stare oznake samo z dokazom, da ob ponovni objavi ne nastanejo dvojniki. |
| Dnevniki in revizije | Zgodovina zagonov kopij nima ugotovljenega avtomatskega roka. Revizijski dnevnik PG ima dejanski 30-dnevni SQL pogoj, ne sledi nujno nastavitvi auditDays; neomejeno število v tem času. Povzetki delavcev imajo 400-dnevno čiščenje. | Za zagone obdržati podrobnosti npr. leto in nato mesečne agregate; za audit poenotiti pravilo šele po pregledu konfiguracije. Ne skrajšati brez odločitve. |
| Odjemalec | Pri dejanski sinhronizaciji se lahko še naloži celotna vrsta z datotekami. Neuporabljeni računi na skupni napravi morda ne sprožijo pregleda. Ključi opomb po obdobjih ter stanje zloženih/razširjenih skupin lahko preživijo svoje zapise. | Indeks po računu in datumu, obdelava po eni datoteki; števec čakajočih bajtov in starosti. Ne počistiti neoddanega dela ob odjavi. |
| Fotografije, PDF, video | Razširjeni bitni pomnilnik slike 4.000 × 3.000 × 4 je 48 MB na površino, še pred začasnimi plastmi in GPU. Več odprtih zavihkov to pomnoži. | Meriti pomnilnik procesa, zunanje medpomnilnike, opravila za predogled in odklopljene elemente po 100 odpiranjih na telefonih. Omejiti sočasno dekodiranje, po zaprtju sprostiti površine in URL-je. |
| Kopije in obnova | Manifest in CSV še rasteta s številom zapisov. Nedosegljiv Drive, stalen konflikt za zaklep ali ena stara napaka lahko preprečijo čiščenje. CSV na Drive se posodobi na istem ID-ju, ne nastane nov dnevni dokument; starih revizij in porabe celotnega računa pregled ni meril. | Beležiti čas zadnje uspešne rotacije in preverjanja referenc, ne le zadnjega prenosa. Srednjeročno preveriti deduplicirane medije po hashih in neodvisne sezname vsake kopije. |
| Orodja za povrnitev | Stari [namenski pripomoček](../scripts/restore-attachments-from-recovery.js) prebere izpis tar, posamezno datoteko ali dump z mejo 32 MiB. Ni primeren za današnji največji video. Ločen ročni uvoz ZIP prek brskalnika ima 1.500 MiB in 20.000 vnosov. | Pred uporabo preurediti selektivno obnovo v tok z varnim začasnim ciljem in preverjanjem vsebine. Meji nista omejitev standardne strežniške obnove celotnega recovery paketa. |

## Predlagani naslednji koraki – niso vklopljeni

**A. Pred objavo.** Potrditi primer manjkajočega izvirnika in predogleda. Zaščititi zadnji dejansko dober komplet pred rotacijo. Če ni obnovljiv, evidentirati točno izjemo za identifikator in pričakovano stanje, z razlogom, lastnikom in datumom ponovnega pregleda. Izjema ni dovoljenje za izbris drugih vsebin ali za prikrivanje nove napake. Kopijo označiti kot delno. Zdaj je implementirana varnejša zaustavitev fizičnega čiščenja ob neujemanju, ne izjeme.

**B. Dvostopenjski iztek.** Predlagam ohraniti 12 mesecev po zadnji zahtevani potrditvi/arhiviranju in 30 dni za koš, nato 7 dni karantene za kandidate. Za vsak dogodek in hash evidentirati stanje, čas, razlog blokade, število ponovitev in najstarejšo čakajočo spremembo. Pregled mora teči tudi brez prometa in se nadaljevati po restartu. Pred končnim posegom znova preveriti aktualne potrditve, popravke, koš, vse dodelitve, Undo, prejšnje različice, osnutke in najeme ter dokazati obnovljivost. Nova referenca ali sprememba prekliče kandidata. Po izteku odvezati najprej reference v transakciji in šele nato varno odstraniti fizično datoteko brez ostalih sklicev. Ponovni zagon po prekinitvi ne sme podvojiti dejanj ali izbrisati pravkar obnovljenega vira.

**C. Kopije.** Najprej ohraniti polne pakete in obstoječi ritem. Ko prosti prostor ne zadošča za pričakovano rast, preiti na bloke medijev, označene po vsebini in ne po verziji: en prenos na hash, vsak posnetek z neodvisnim seznamom vseh potrebnih datotek. Nikoli brisati bloka, če ga uporablja katerakoli veljavna, zadržana ali še nastajajoča kopija. Ob manjkajočem seznamu čistilnik ustaviti. Ločen redni samostojen cel paket, preskus obnovitve iz najstarejšega in najnovejšega posnetka na prazno okolje, zatem šele preklop. Skupni hash pomeni tudi skupno točko odpovedi; potrebna je dodatna ločena kopija. Ni predloga za skrajšanje poslovne hrambe.

**D. Spremljanje.** Na strežniku primerjati dnevne agregate 90 dni, nato mesečne 15 let, brez vsebin dogodkov. Meriti tudi starost nezaščitenih datotek, zadržane bajte po razlogu, prosto mesto na disku, velikost delovne mape, odjemalsko čakalno vrsto, pomnilnik JS po primerljivi obremenitvi, RSS in zunanji pomnilnik procesa. Začetni pragovi za dogovor:

- takoj: manjkajoč izvirnik, nedelujoča obnova, manjkajoča evidenca ali sum izgube novih zapisov;
- po 36 urah brez preverjenega prenosa (obstoječi privzeti nadzor) ter dodatno po 3 preskočenih čiščenjih ali 48 urah brez pregleda arhiva;
- seja več kot 24 ur čez rok, kandidat več kot 7 dni čez rok brez razloga, rast aktivnih datotek pri nespremenjenem številu sklicev;
- prostega prostora manj kot za 90 dni trenutne neto rasti ali manj od rezerve za izdelavo in obnovo celotnega paketa; ob manj kot 30 dneh nujno ukrepanje;
- vsak teden primerjati spodnjo raven izkoriščenosti po enaki obremenitvi in isti verziji. Trajen dvig glede na število odprtih naprav/zahtev raziskati s profiliranjem na kopiji. Sam visok vrh brez trenda ni dokaz puščanja.

## Kako ponoviti in kaj je bilo preverjeno

- V produkciji uporabiti le bralno vlogo in `psql -X -v ON_ERROR_STOP=1 -f scripts/storage-health.sql` z že izbrano bazo Ure. Skripta ne vrača imen, vsebin, tokenov ali ključev datotek. Poizvedbe imajo časovno omejitev, preberejo tudi večja polja JSON, zato jih ne izvajaj ob vsaki zahtevi. Pregled 30 dni koša je primerjalna meja; dejansko nastavitev preveri v konfiguraciji. Manjkajoči podatek o preverjanju medijev pomeni »ni bilo merjeno«, ne »ni napak«. Pregled ne preverja fizičnih datotek. Skripta je bila izvedena; ni dodanega samodejnega zbiranja.
- `npm test`: 447 uspešnih, 0 neuspešnih, en Windows preskok (simbolne povezave). Isti preskočeni preizkus na Linuxu z umetnimi datotekami uspešen.
- Izolirani PostgreSQL 18: 47 preverjanj in 3 preverjanja obnovitve. Med drugim 1.002 potekli seji, zaklenjena vrstica in veljavne seje, zaščita pred zapisom okrnjenega posnetka, sočasna sprememba med izvozom in nalaganje med izdelavo kopije. Preverjena obnovitev običajnega in očiščenega paketa, kontrolnih vsot testnih medijev in ujemanja CSV. Brez pisanja v produkcijsko bazo.
- Izbrani samodejni testi E2E: 20 Chromium in 20 Firefox, vključno s stranjenjem dejavnosti, zagonom, čakalno vrsto, koledarjem in urejanjem slik. To ni celotna zbirka vseh uporabniških poti in ne test na fizičnem telefonu.
- Še pred spreminjanjem dejanskih rokov ali rotacije: izolirana kopija baze in medijev, onemogočena zunanja pošta/Drive/koledar, simulacija 180 mesecev z izpadi, zamenjanimi potrditvami, skupnimi prilogami, izgubljenim omrežjem, polnim diskom in prekinitvijo med fazami. Za vsak mesec dokazati, da se vsaka še dovoljena referenca odpre, se pretekli zneski ne spremenijo in noben dovoljeni kandidat ne ostane brez razloga. Ni bil opravljen 15-letni neprekinjen preizkus ali obnovitev trenutne produkcijske kopije.
