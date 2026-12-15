# INDUS Ure – varnostne posodobitve npm

Velja le za Ure. Posodobitve OS, Node, baze, Nginxa ali Faktur niso vključene.
GitHub: Dependabot alerts + security updates. Omejeni opravili v .github/workflows
ločita teste na začasnem gostitelju (brez produkcijskih dostopov) od združevanja
preverjenih predlogov izključno s privzete veje. Uporablja se javni bralni GitHub API.
Če postane repozitorij zaseben, je pred prehodom treba urediti ločen bralni dostop.
Nikoli ne shranjuj izdajnih ključev, kopij in rezultatov obnov na GitHubu.

## Pravila

* Sistem na gostitelju vsake štiri ure preveri zaklenjene produkcijske odvisnosti
  aktivne izdaje pri npm. Petminutni časovnik ob odprti potrditvi preverja GitHub;
  dnevni nadzornik preverja zamudo nad 24 h. Preveri tudi oba časovnika po obnovi.
* Popravki so pregledani glede na resnične ugotovitve npm. Samodejna združitev
  samo za podpisan predlog Dependabota, eno dovoljeno knjižnico in stabilen
  PATCH brez spremembe grafa, skript ali dodatnih datotek. Zahtevani so uspešni
  testi točnega predloga, kontrola integritete, uradni npm in čist pregled.
  Predlogi iz razvojnih vej in nepotrjene spremembe kode se ne nameščajo.
* Če več neodvisnih ranljivosti ni mogoče popraviti posamično do čistega
  pregleda, pripravi skupen pregledan predlog. Spremembe programske kode,
  okolja ali izdajnih orodij vedno zahtevajo ločeno ročno pripravljeno izdajo.
  Posodobitev samega repozitorija nikoli ne prepiše skrbniških orodij.
* Objava: pon–čet od 09:00 do pred 15:00 Europe/Ljubljana. Izjema je samo
  odobrena prva izdaja. Pred preklopom se testira izoliran PostgreSQL z obnovo
  in povrnitvijo, nato se zahteva sveža preverjena kopija. Preklop preveri
  delovanje procesa, začetno stran in zdravje API; ob odpovedi vrne kodo,
  ne obnavlja poslovnih podatkov. Testi zagona ne odkrijejo vseh poslovnih napak.
* Predlogi zunaj samodejnih pravil, ki prestanejo preverjanje Dependabota,
  zahtevajo izrecno potrditev lastnika s povezave na GitHub v e-pošti.
  Primerjaj SHA in izberi Create a merge commit (ne squash ali rebase).
  Zavrnitev: zapri predlog brez združitve. Ne odgovarjaj po e-pošti.
  Obvestilo gre samo lastniku prek obstoječe povezave za pošiljanje iz Ure.
  Če preneha delovati Google povezava, preveri tudi sistemski dnevnik.
  Status v aplikaciji je dostopen šefu; običajni uspehi ne pošiljajo pošte.

## Upravljanje

* Pregled: npm run security:scan; strogo preverjanje: npm run security:verify.
  Za ročno obravnavo pripravi v čisti kopiji npr. node scripts/security-update.js
  prepare ime=1.2.3 in preglej diff. Izhod 1 ob preostalih opozorilih. Nikoli
  npm audit fix --force. Pri prehodu Google odjemalca in readdir-glob preveri
  ter po možnosti odstrani omejeni preglasitvi v package.json.
* Ročno nameščanje orodij: le iz pregledanega arhiva točnega commita na
  preverjenem strežniku. Skripte security-install nikoli ne kliči iz PR opravila.
  Pred vključitvijo zgradi izdajo s security-build in potrdi s security-qa.
  Obvezni so tudi npm test in obe izolirani brskalniški zbirki. Prvi predlog
  registrira skrbnik s security-runner.js initial PR HEAD_SHA BASE_SHA.
  Predlog potrebuje dokaz QA in nič opozoril. Vklopi oba časovnika šele nato.
* Preverjanje: systemctl list-timers 'indus-ure-security*' in
  journalctl -u indus-ure-security.service -u indus-ure-security-watch.service.
  Nujna zaustavitev prihodnjih objav: ustavi časovnik indus-ure-security.timer
  in onemogoči Ure security merge v Actions. Preveri že tekočo objavo.
  Po napaki preveri stanje aktivne izdaje, posnetek in oba dnevnika.
  Ne briši dokazil in ne ponavljaj iste izdaje na slepo. Izvedi novo pregledano
  izdajo po OPERATIONS.md. Sprememba aktivne revizije prekliče čakanje.
