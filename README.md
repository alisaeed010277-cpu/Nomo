# برنامج الكتاكيت والعلف والأدوية — Poultry Trading PWA

## عربي

تطبيق ويب عربي (RTL) يعمل بدون إنترنت، لنشاط تجاري بثلاثة بنود منفصلة تمامًا:
الكتاكيت، العلف، الأدوية — كل بند بعملائه ومورديه وأصنافه وفواتيره وأرباحه
واستحقاقات مورديه، مع لوحة مجمعة ومصاريف مشتركة تُوزَّع بسياسة توزيع.

**المرحلة الحالية: M1** — تطبيق محلي كامل على جهاز واحد للمالك.
المزامنة والموظفون والصلاحيات تأتي في M2 وM3.

### النشر على GitHub Pages
1. أنشئ مستودعًا جديدًا خاصًا بهذا التطبيق (مثلًا `pt-app`).
2. ارفع محتويات هذا المجلد كما هي إلى جذر المستودع.
3. من إعدادات المستودع فعّل Pages من فرع `main`.
4. افتح الرابط على التليفون واختر «إضافة إلى الشاشة الرئيسية» لتثبيته كتطبيق.
   كل الروابط نسبية، فيعمل التطبيق داخل مسار المشروع بدون تعديل.

### الخط والأيقونات
- خط Cairo موجود في `fonts/Cairo.woff2` (ومعه `Cairo.ttf` احتياطيًا).
- الأيقونات موجودة في `icons/` (192 و512 وmaskable وSVG).

### تشغيل الاختبارات
```bash
node --test tests/domain.test.mjs   # اختبارات المنطق الحسابي
python3 qa_browser.py               # اختبار متصفح شامل (يحتاج Playwright)
python3 qa_extra.py                 # ترحيل + نسخة احتياطية + توزيع
```

### النسخ الاحتياطي والاستعادة
من داخل التطبيق: المجمّع ← مركز النسخ الاحتياطي ← تنزيل نسخة احتياطية.
للاستعادة اختر الملف (`.json` أو `.txt`) واكتب «استبدال» للتأكيد.
توجد لقطات داخلية يومية، لكنها لا تنجو من مسح بيانات الموقع — الملف المنزّل
هو الحماية الحقيقية.

### عند إصدار نسخة جديدة
ارفع رقم نسخة كاش الـ Service Worker في `sw.js` (`pt-cache-v1` ← `pt-cache-v2`)
حتى تصل التحديثات للأجهزة، وحدّث `CHANGELOG.md`.

---

## English

Offline-first Arabic (RTL) PWA for a poultry-supply trading business with three
fully separate divisions (chicks, feed, medicines), a consolidated dashboard,
and shared expenses allocated by policy.

**Current milestone: M1** — complete local single-device owner app.
Sync (M2), employees/permissions (M3) and hardening (M4) follow.

### Deploy (GitHub Pages)
Create a dedicated repository, push this folder's contents to its root, enable
Pages from `main`, open the URL on a phone and "Add to Home Screen".
All URLs are relative, so it works inside a project path.

### Tests
`node --test tests/domain.test.mjs`, plus Playwright suites `qa_browser.py`
and `qa_extra.py`.

### Backup / restore
In-app: Consolidated → Backup centre → download. Restore accepts `.json`/`.txt`
with typed confirmation. Internal snapshots do not survive a full site-data
wipe; the exported file is the real protection.

### Releasing
Bump the service-worker cache version in `sw.js` on every release and update
`CHANGELOG.md`.
