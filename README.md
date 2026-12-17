# إدارة توزيع مستلزمات الدواجن — Poultry Supply PWA

تطبيق ويب يعمل بدون إنترنت لإدارة تجارة مستلزمات الدواجن بثلاثة أقسام: **الكتاكيت** و**العلف** و**الأدوية**.
كل البيانات تُخزَّن على الجهاز نفسه (IndexedDB)، والتطبيق يصلح للعمل على أكثر من موبايل وكمبيوتر.
**الحالة:** المراحل M1–M4 مكتملة: التطبيق يعمل محلياً، ويربط حتى ٤ أجهزة بمساحة عمل واحدة عبر Cloudflare Worker + D1 (مجلد `backend/`)، وفيه نموذج الربح والآجل والشيكات (M3)، والمستندات بملف PDF وExcel والمستخدمون وسجل التدقيق (M4).

بلا خادم مضبوط، التطبيق محلي ١٠٠٪ ولا يرسل أي طلب. بعد ضبط عنوان الخادم من شاشة «المزامنة» فقط تبدأ المزامنة.

---

## 1. ما الذي يفعله التطبيق (حتى المرحلة الرابعة)

- ثلاثة أقسام منفصلة، وكل قسم له عملاؤه وموردوه وأصنافه ومستنداته، وشاشة **المجمّع** تجمع الثلاثة.
- فواتير بيع وشراء، مرتجعات، تعويضات، وإشعار خصم من مورد — بترقيم تلقائي غير قابل للتعديل (`CH-S-A-0001`).
- تحصيل ومدفوعات (على الحساب أو مخصصة على فواتير)، خزائن نقدية وبنكية، وتحويلات بينها.
- أرصدة العملاء والموردين، كشف حساب، وأعمار ديون بالفيفو.
- مخزون بتكلفة متوسط مرجّح تُحسب بإعادة تشغيل المستندات، مع السماح بالمخزون السالب وتنبيه واضح.
- مصاريف مباشرة ومشتركة، قوالب شهرية بترحيل يدوي، وسياسة توزيع المصاريف المشتركة (نسب ثابتة / حسب المبيعات / بالتساوي / بدون) بنسخ مُؤرَّخة وبتوزيع يضبط الفارق بالقرش.
- لوحة مجمّعة ولوحة لكل قسم، و١٦ تقريراً مع تصدير CSV وطباعة.
- نسخ احتياطي: ملف تصدير + لقطات داخلية في قاعدة منفصلة، واستيراد مع تحقق وتأكيد كتابي. النسخ **محلي فقط** ولا يُرفع للسحابة.
- **مزامنة (M2)**: ربط الأجهزة بمساحة عمل واحدة عبر Worker + D1، عمل بلا إنترنت أولاً، رفع/سحب بمؤشر واحد، تعارضات محفوظة للمالك، أجهزة قابلة للإلغاء، وحماية من المسح ومن مساحة عمل مختلفة.
- وضع بيانات تجريبية في قاعدة منفصلة (`ptDemo`) للعرض على العميل.
- **مستندات (M4)**: فاتورة بيع/شراء/مرتجع، إيصال تحصيل/سداد، كشف حساب، «ملخص اليوم»، ومستند لكل تقرير — تُرسم على A4 وتُكتب ملف PDF بلا مكتبات، مع معاينة، تنزيل، مشاركة، طباعة، واتساب، وتصدير Excel من الورقة نفسها. ترويسة الشركة وشعارها من الإعدادات، واسم من أنشأ المستند يُطبع عليه.
- **مستخدمون (M4)**: حتى ٥ مستخدمين بصلاحية كاملة من شاشة «المستخدمون» (إضافة، تعطيل، إعادة تعيين الرمز، أجهزة كل مستخدم، إلغاء جهاز)، وسجل تدقيق لكل تغيير. العامل ينشئ جدول التدقيق بنفسه عند أول استخدام.

## 2. النشر على GitHub Pages

1. أنشئ مستودعاً جديداً خاصاً بالتطبيق (المسار `/اسم-المستودع/`).
2. ارفع كل ملفات المشروع كما هي (بدون أي بناء أو npm).
3. من **Settings → Pages** اختر الفرع `main` والمجلد `/root`.
4. افتح الرابط: `https://<user>.github.io/<repo>/`.

كل المسارات نسبية (`./`)، لذلك يعمل التطبيق داخل مسار المشروع بدون تعديل.
لا تفتح `index.html` من القرص مباشرة (`file://`) لأن المتصفح يمنع Service Worker وقتها.

### الخط العربي

الخط العربي **مضمّن في التطبيق**: `fonts/Cairo-arabic.woff2` و`fonts/Cairo-latin.woff2` (خط Cairo المتغير، أوزان 200–900).
لا يحتاج التطبيق أي تنزيل ولا أي إعداد، ويعمل بنفس الشكل بدون إنترنت.
`fonts/README.md` يشرح كيف تُستبدل بالخط الذي تفضله إن أردت.

### الأيقونات

`icons/icon.svg` و`icon-192.png` و`icon-512.png` و`icon-maskable-512.png` موجودة وجاهزة.
لو غيّرت الشعار: عدّل `icons/icon.svg` ثم نفّذ `python3 icons/make-icons.py` (يحتاج Python وPillow وChrome).

## 3. التشغيل والاختبار

لا يوجد build ولا npm. كل شيء ملفات ثابتة.

```bash
# فحص ساكن: صياغة كل ملف، وجود كل استيراد، عدم وجود أي رابط خارجي، اكتمال قائمة الكاش
node tests/qa.check.mjs

# اختبارات الوحدة + الخادم + المزامنة + المستندات والمستخدمين (١٦٢ اختباراً)
node --test 'tests/*.test.mjs'

# الخادم محلياً على node:sqlite مع خدمة التطبيق على نفس الأصل
node backend/dev-server.mjs --reset --iterations 10000
# ثم افتح http://127.0.0.1:8787/

# مسار متصفح حقيقي بجهازين (يحتاج python3 + playwright + Chrome)
python3 tests/sync.browser.py

# اختبارات المتصفح (اختيارية، تحتاج python3 + playwright + Chrome)
python3 tests/qa.browser.py --viewport 390x844 --viewport 1440x900 --themes light,dark --shots
python3 tests/qa.flow.py
python3 tests/m4.docs.py        # فاتورة: بناء المستند، الـPDF، والمعاينة في الواجهة
python3 tests/m4.statement.py   # كشف حساب + تنزيل Excel من المعاينة
python3 tests/m4.users.py       # المستخدمون على قاعدة بالمخطط القديم (M2) بلا جدول تدقيق
```

نتائج آخر تشغيل موجودة في `tests/qa-report.json` والصور في `tests/qa-shots/`.

## 4. النسخ الاحتياطي والاستعادة

- **مركز النسخ** (المزيد ← النسخ الاحتياطي، أو الإعدادات ← البيانات): زر تصدير ينشئ `backup-YYYY-MM-DD.json`، وزر مشاركة يرسل نسخة `.txt` بنفس المحتوى.
- نسخة يومية تلقائية عند أول فتح كل يوم باسم `backup-auto-YYYY-MM-DD.json`؛ لو منع المتصفح التنزيل يظهر شريط تنبيه ثابت.
- لقطة داخلية تُؤخذ تلقائياً قبل الاستيراد وقبل ترقية قاعدة البيانات، في قاعدة منفصلة `ptBackup` (آخر ٧ يومية + ٥ قبل عمليات خطرة).
- الاستيراد: يعرض عدد السجلات في كل جدول، يطلب كتابة كلمة «استبدال»، ويأخذ لقطة قبل التنفيذ، ويرفض استبدال بيانات موجودة بملف فارغ.
- **بصراحة:** اللقطات الداخلية لا تنجو من مسح بيانات الموقع بالكامل. الملف الذي تصدّره أنت (أو نسخة السيرفر في M2) هو الحماية الحقيقية.

## 5. تحديث الإصدار

عند كل نشر جديد: غيّر `CACHE_NAME` في `sw.js` من `pt-cache-v1` إلى `pt-cache-v2` وهكذا.
التطبيق يعرض شريط «يوجد إصدار جديد — تحديث الآن»، وعند التفعيل يحذف فقط الكاشات التي تبدأ بـ`pt-cache-`.

## 5.1 قفل الترخيص (للمالك فقط)

الحالة على السيرفر مش على الجهاز. مفيش صف = الترخيص شغّال عادي (وده الوضع الافتراضي، ومفيش أي أثر على الشاشة). صف بـ`locked = 1` = التطبيق للقراءة فقط: العرض والتقارير شغالين، والإضافة والتعديل والحذف مرفوضين.

للقفل، نفّذ على قاعدة D1:

```sql
CREATE TABLE IF NOT EXISTS workspace_license (
  workspace_id TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
INSERT INTO workspace_license (workspace_id, locked, updated_at)
VALUES ('<workspace-id>', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(workspace_id) DO UPDATE SET locked = excluded.locked, updated_at = excluded.updated_at;
```

وللفتح من جديد: نفس الجملة بـ`locked = 0`، أو `DELETE FROM workspace_license WHERE workspace_id = '<workspace-id>';`.

الجهاز بيعرف الحالة أول ما يفتح (من `/me`) ومع كل سحب، وبيخزّنها محليًا، فجهاز أوفلاين يفضل شغال لحد أول اتصال بالسيرفر. والسيرفر كذلك بيرفض أي رفع (`/sync/push`) وهو مقفول، فمفيش طريق يكتب من غير ما يعدّي على السيرفر.

## 6. بنية المشروع

```
index.html, manifest.webmanifest, sw.js, README.md, CHANGELOG.md
css/    tokens.css base.css layout.css components.css print.css
js/     main.js router.js db.js store.js backup.js audit.js demo.js
        config/   divisions.js backend.js
        domain/   money.js qty.js stock.js ledger.js profit.js allocation.js reports.js search.js
        i18n/     ar.js
        sync/     api.js outbox.js engine.js status.js rules.js clock.js seed.js
        auth/     session.js permissions.js                  (permissions تُملأ في M3)
        ui/       components.js sheet.js toast.js charts.js format.js
        docs/     renderer.js pdf.js canvas.js documents.js preview.js xlsx.js files.js
                  amount-words.js logo.js
        ui/views/ dashboard parties items documents payments accounts expenses reports
                  settings backup-view users conflicts login devices
backend/  worker.js schema.sql README-backend.md smoke-test.md dev-server.mjs wrangler.toml
tests/    domain.*.test.mjs store.boot.test.mjs db.migration.test.mjs
          backup.roundtrip.test.mjs i18n.test.mjs qa.check.mjs qa.browser.py qa.flow.py
fonts/ icons/
```

### ملاحظات على البنية

- `js/demo.js` و`tests/qa.*` و`icons/make-icons.py` و`fonts/README.md` إضافات على الشجرة المطلوبة: مولّد البيانات التجريبية وأدوات الفحص، وكلها خارج التطبيق نفسه.
- `backend/` فيه الخادم كاملاً: `worker.js` (وحدة واحدة بلا تبعيات تُلصق في لوحة Cloudflare)، `schema.sql`، `README-backend.md` (خطوات من الموبايل)، `smoke-test.md`، و`dev-server.mjs` الذي يشغّل نفس العامل على node:sqlite للاختبار المحلي.
- `js/sync/*` و`js/auth/session.js` و`js/ui/views/users.js` و`conflicts.js` و`login.js` ملفات حقيقية بواجهات مسمّاة وتعليق يحدد المرحلة التي تملؤها، بدون منطق وبدون واجهة نصف مبنية.
- `js/auth/permissions.js` استثناء واحد: الدالة `can(action, division)` تعمل في M1 وتعيد `true` لأن المستخدم الوحيد هو المالك. كل الشاشات تناديها بالفعل، لذلك M3 يستبدل جسمها فقط.

## 7. قرارات التنفيذ (مأخوذة من إجابات المالك)

1. الكمية `qty3` بالوحدة المختارة في السطر، والسعر لكل نفس الوحدة. التحويل للوحدة الأساسية يحدث فقط عند كتابة حركة المخزون، والتكلفة المتوسطة دائماً بالوحدة الأساسية.
2. `documents.totals` لا تُخزَّن ولا تُزامَن؛ تُحسب من الأسطر وخصم الفاتورة على كل جهاز.
3. الجداول المتزامنة: parties, openingBalances, items, documents, payments, accounts, transfers, expenses, recurringExpenseTemplates, allocationPolicies, auditLog, settings — مع عمود `division` في `openingBalances` و`accounts`.
4. ملفات M2/M3 موجودة كواجهات فقط.
5. في الأدوية: تاريخ الانتهاء (شهر/سنة) مطلوب في أي سطر شراء جديد، ورقم اللوط **غير مطلوب** — الأدوية بتتتبع بالصلاحية مش باللوط، و`lotRequiredOnPurchase` مساوية false في الأقسام الثلاثة. تعديل فاتورة قديمة بدون تاريخ انتهاء مسموح مع تحذير ظاهر.

## 8. الافتراضات التي لم يذكرها الطلب

هذه كل القرارات التي أخذتها بنفسي لأن الطلب لم يحسمها. راجعها، وأي واحدة غير مناسبة نغيّرها:

1. **التعويض** يخرج مخزوناً بمتوسط التكلفة ويُخصم من صافي المبيعات بدون أي حركة خزينة (بضاعة مجانية للعميل).
2. **إشعار الخصم من مورد** (`purchaseCredit`) لا يحرّك مخزوناً؛ يخصم من رصيد المورد فقط.
3. **المرتجع النقدي**: `paidNow` في مرتجع البيع (فلوس رجعت للعميل) يُضاف مرة أخرى على رصيد العميل فوق المعادلة المذكورة في الطلب، و`paidNow` في مرتجع الشراء (فلوس رجعت من المورد) تُخصم من رصيد المورد. بدون ذلك يصبح الرصيد خطأ عند رد النقدية.
4. **الدفعات** تحمل `role` و`direction`؛ الاسترداد هو دفعة في الاتجاه المعاكس (صرف للعميل، تحصيل من المورد).
5. **دقة التكلفة**: متوسط التكلفة محفوظ داخلياً بدقة أجزاء من القرش (عدد صحيح ×1000) لتجنّب الانحراف، ويُعرض بالقرش. تكلفة المبيعات = تقريب نصف لأعلى (qty3 × costMilli ÷ 1,000,000).
6. **الأصناف التي لا تتتبع المخزون** لا تُنشئ حركة، وتكلفتها من `defaultCost`، وتظهر في تقرير «أصناف بدون تكلفة» إذا كانت صفراً.
7. **خصم الفاتورة** يُوزَّع على الأسطر بالنسب مع ضبط الفارق (largest remainder)، وأساس تكلفة سطر الشراء صافي بعد خصم السطر وخصم الفاتورة.
8. **الرصيد الافتتاحي** يُعامل كأقدم بند مفتوح في أعمار الديون (يظهر في شريحة أكثر من ٩٠ يوماً لأنه بلا تاريخ استحقاق).
9. **بدون سياسة توزيع** (أو بطريقة «بدون») يبقى المبلغ غير موزَّع: صافي ربح القسم = هامش المساهمة، وإجمالي الشركة يظل = مجموع هوامش المساهمة − المصاريف المشتركة. تطابق «مجموع صافي الأقسام = صافي الشركة» يتحقق فقط عندما يكون كل المشترك موزَّعاً، والتطبيق يعرض المبلغ غير الموزَّع بصراحة.
10. **طريقة «حسب المبيعات»** تستخدم صافي مبيعات نفس الشهر (مبيعات − خصومات − مرتجعات − تعويضات)، وترجع للتوزيع بالتساوي إذا كانت مبيعات الشهر صفراً.
11. **الرمز السريع** (قفل الجهاز) يُحفظ في مخزن `meta` المحلي فقط، لا في الإعدادات المتزامنة، حتى لا ينتقل سر جهاز لجهاز آخر. شاشة القفل نفسها في M2 مع تسجيل الدخول.
12. **حقول التاريخ** حقول نصية محكومة بترتيب `dd/mm/yyyy` في كل الشاشات (وليس منتقي المتصفح الأصلي، لأنه يتبع لغة الجهاز ويعرض `mm/dd/yyyy`). تقبل أرقاماً عربية-هندية و`/` أو `-`، وتتحقق من صحة التاريخ قبل الحفظ، وتُخزَّن ISO. حقل الشهر يُعرض `شهر/سنة` ويُخزَّن `YYYY-MM`.
13. **النسخ الاحتياطي** يحتوي الجداول المصدرية فقط، بدون بيانات محسوبة وبدون قائمة الانتظار؛ الاستيراد يعيد بناء المشتقات ويُنشئ صفوف مزامنة عادية.
14. **الترقيم** لكل (قسم، نوع) على حدة، وكود الجهاز `A` في M1.
15. **حذف طرف أو صنف** حذف ناعم (tombstone)؛ المستندات القديمة تبقى، وأي مرجع ناقص يظهر في تقرير «سلامة البيانات».
16. **الألوان** لكل قسم مثبتة في `css/tokens.css`؛ يمكن تغيير أسماء الأقسام من الإعدادات في M1، أما الألوان فتُعدَّل من ملف الـCSS.
17. **اسم النشاط الافتراضي** «تجارة مستلزمات الدواجن» حتى تكتبه من الإعدادات.
18. **البيانات التجريبية**: ٣ أشهر، حوالي ٢٠٠ مستند، مبنية ببذرة ثابتة فتتكرر بنفس الشكل.

## 9. ما لم يُتحقق منه في هذه المرحلة

- لم يُجرَّب على موبايل حقيقي أو Safari على iOS (التجربة تمت على Chrome سطح مكتب بمقاسات ٣٦٠ و٣٩٠ و٧٦٨ و١٤٤٠).
- **الطباعة**: `print.css` مكتوب (A4، رأس، جداول RTL، تكرار رؤوس الجداول) لكن لم تُطبع ورقة فعلية على طابعة.
- **الأداء مع ١٠٠٠٠ مستند** لم يُقس: أكبر مجموعة مُختبرة ٢٠٠ مستند. اللوحة تُخزّن المشتقات مؤقتاً وتُعاد بناؤها عند الكتابة.
- **الخط العربي**: ملف `Cairo.woff2` غير موجود؛ التطبيق يعمل بخط النظام حتى تضيفه.
- **ترقية Service Worker** بين إصدارين حقيقيين لم تُجرَّب على استضافة فعلية (المنطق مكتوب: كاش بإصدار، وحذف كاشات `pt-cache-` القديمة فقط).
- **M2**: لم يُنشر على Cloudflare من هنا، ولم يُقس زمن تسجيل الدخول على تشغيل Cloudflare الحقيقي (تقدير Node: ~٢٠ مللي ثانية لـ١٠٠٬٠٠٠ تكرار، وحد الخطة المجانية ١٠ مللي ثانية). التفاصيل وخيارات المعالجة في `backend/README-backend.md` القسم ٩.
- **M2**: iOS/Safari لم يُجرَّب، وإلغاء جهاز حقيقي ثم إعادة ربطه على جهازين فيزيائيين لم يُجرَّب (المنطق مُختبر على الـAPI).
- **النسخ الاحتياطي التلقائي** جُرِّب في متصفح سطح المكتب فقط؛ سلوك منع التنزيل على iOS يظهر كشريط تنبيه لكنه غير مُختبَر على جهاز iOS.

## 10. English summary

Offline-first Arabic (RTL) PWA for a poultry-supply trading business with three divisions (chicks, feed, meds). Vanilla ES modules, no framework, no bundler, no runtime dependency and no remote asset: the only network calls in later milestones go to the app's own backend.

- Local source of truth in IndexedDB (`ptApp`), derived data rebuilt on every device and never synced.
- Integer piasters for money, thousandths for quantities, one rounding helper, Arabic-Indic input accepted.
- Weighted-average cost by deterministic replay of stock movements; negative stock allowed and flagged.
- Shared expenses allocated to divisions with versioned policies and largest-remainder splits, so company net profit never depends on the allocation method.
- Versioned, non-destructive migrations with a snapshot taken before any upgrade.
- Backup/restore with checksum, typed confirmation, empty-write guard and rolling snapshots in a separate database (`ptBackup`).
- Milestones M1–M4 are done: local app, cloud sync over a Cloudflare Worker + D1, the profit/credit/cheque model, printable documents (PDF and Excel, no libraries), and up to five full-access users with an audit trail the Worker creates for itself.
- Verify with `node tests/qa.check.mjs`, `node --test 'tests/*.test.mjs'`, and the optional browser QA scripts in `tests/`.

## M5 — التقوية والاستعادة والأداء والإصدار

- **اختبار فوضى مُولَّد (٥٠٠ بذرة)**: أربعة أجهزة محاكاة ومستخدمان على محرّك المزامنة الحقيقي والعامل
  الحقيقي، كتابات عشوائية على كل الجداول، فترات انقطاع، طلبات مكررة ومسقوطة، إعادة تشغيل في منتصف
  الدفع والسحب، انحراف ساعة ±ساعتين، استيراد مدموج، وتعطيل مستخدم أثناء التشغيل.
  التشغيل: `sh tests/m5.chaos.seeds.sh 1 500 10` (عملية لكل بذرة — ساعة المزامنة متغيّر عام، فالعزل
  ضروري). النتيجة المسجّلة في `tests/m5-chaos-per-seed-*.txt`.
- **مراجعة أمان**: `docs/SECURITY-REVIEW.md` — سياسة CSP، فحص XSS، حدود الطلب، الرموز والتقييد، الأسرار.
- **قياسات أداء**: `docs/PERFORMANCE.md` — ١٠٬٠٠٠ فاتورة و٣٬٠٠٠ طرف و١٬٥٠٠ صنف، وخنق معالج ٤×.
- **دليل استعادة**: `docs/RECOVERY-RUNBOOK.md` — عشر تدريبات مع النتيجة المتوقعة.
- **فحص سلامة البيانات**: الترس ⚙ ← «فحص سلامة البيانات» — للقراءة فقط، يبلّغ ولا يصلح
  (`js/domain/integrity.js`).
- **أدوات المالك**: «تنزيل نسخة السيرفر» مع تذكير أسبوعي، وعدّاد طلبات اليوم مقابل حد Cloudflare،
  في شاشة المزامنة.
- **دليل سريع وقائمة إصدار**: `docs/QUICK-GUIDE.md` و`docs/RELEASE-CHECKLIST.md` وقوائم فحص
  الأجهزة الحقيقية في `docs/OWNER-CHECKLISTS.md`.
- **السياسة الأمنية في الصفحة**: `index.html` يحمل `<meta http-equiv="Content-Security-Policy">`
  بـ`script-src 'self'`؛ ناظر التحميل في `js/boot-guard.js` حتى لا تحتاج الصفحة سكربتًا داخليًا.
  `connect-src` يسمح بأي `https:` لأن عنوان الـWorker يُضبط داخل التطبيق؛ ضيّقه إلى نطاقك إن أردت.
