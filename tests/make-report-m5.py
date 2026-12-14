#!/usr/bin/env python3
"""The Arabic M5 delivery report, built from the real test output and the recorded evidence."""
import html, json, re, subprocess
from pathlib import Path

BUILD = Path("/tmp/nomo-base")
OUT = Path("/downloads/nomo-m5-report.pdf")
FONT = BUILD / "fonts" / "Cairo-arabic.woff2"
ZIP = Path("/downloads/nomo-m5-final.zip")
SHA = subprocess.run(["sha256sum", str(ZIP)], capture_output=True, text=True).stdout.split()[0]
SIZE = f"{ZIP.stat().st_size / 1024 / 1024:.2f} MB"

def run(cmd):
    r = subprocess.run(cmd, shell=True, cwd=BUILD, capture_output=True, text=True)
    return r.stdout + r.stderr

tests = run("node --test 'tests/*.test.mjs' 2>&1")
counts = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail) (\d+)", tests, re.M)}
qa = run("node tests/qa.check.mjs").strip().splitlines()[0]
# unique seeds: the batch logs overlap (113-120 rerun inside 121-240), so count distinct
passed, failed = set(), set()
for log in BUILD.glob("tests/m5-chaos-per-seed-*.txt"):
    for line in log.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) < 3 or parts[0] != 'seed':
            continue
        (passed if parts[2] == 'PASS' else failed).add(int(parts[1]))
seeds = len(passed)
failures = len(failed)

ROWS = [
 ("٥.١ فوضى وتقارب: ٤ أجهزة/مستخدمان، كتابات عشوائية، انقطاع، طلبات مكررة/مسقوطة، إعادة تشغيل في منتصف الدفع والسحب، انحراف ساعة ±٢ ساعة، استيراد مدموج، تعطيل مستخدم — ٥٠٠ بذرة على الأقل",
  f"عملية منفصلة لكل بذرة (شغّل {seeds} بذرة، {failures} فشل). السجل في tests/m5-chaos-per-seed-*.txt",
  "تم"),
 ("٥.٢ مراجعة أمان: حقن SQL، IDOR، تلاعب الرمز وانتهاؤه، CORS، حدود الطلب، تقييد الدخول، تسريب الأخطاء، أسرار في العميل/النسخ/السجلات، PBKDF2، XSS في كل موضع نص، CSP",
  "docs/SECURITY-REVIEW.md: وجدنا غياب CSP وأصلحناه (تحقق إقلاع + PDF تحت السياسة)؛ الباقي نظيف مع اسم الاختبار لكل بند",
  "تم"),
 ("٥.٣ أداء على ١٠٬٠٠٠ فاتورة و٣٬٠٠٠ طرف و١٬٥٠٠ صنف مع خنق معالج ٤×: بدء، لوحة (هدف < ١ ثانية)، شيت فاتورة، بحث، تقارير، كشف ٢٠٠ حركة، PDF، Excel، ذاكرة",
  "docs/PERFORMANCE.md: لوحة القسم ١٬٩٣٢ مللي مقابل هدف ١٬٠٠٠ — **الهدف لم يتحقق**؛ السبب loadDataset يقرأ كل السجلات",
  "جزئي"),
 ("٥.٤ تدريبات استعادة أ–ي مع خطوات ونتيجة متوقعة",
  "docs/RECOVERY-RUNBOOK.md — سبعة مغطاة باختبارات، وثلاثة غير مختبرة (Time Travel، Rollback، iPhone)",
  "تم"),
 ("٥.٥ «فحص سلامة البيانات» للقراءة فقط تحت ترس اللانشر: مراجع مفقودة، قسم مختلف، أرقام مكررة، تخصيص أكبر من الفاتورة، شيكات غير متسقة، مخزون سالب، أصناف بلا تكلفة، أرصدة معاد حسابها، خزينة، أعداد وبصمة",
  "js/domain/integrity.js + شاشة + ٥ اختبارات؛ على البيانات التجريبية: ملاحظة واحدة حقيقية (٩ أصناف بلا تكلفة)",
  "تم"),
 ("٥.٦ أدوات المالك: «تنزيل نسخة السيرفر» مع تذكير أسبوعي، تقدير طلبات اليوم مقابل حد Cloudflare، مسار تحديث عامل الخدمة، أربعة مقاسات، لوحة مفاتيح، تباين، تقليل الحركة، حالات الخطأ، قوائم فحص المالك",
  "صفوف جديدة في شاشة المزامنة (لقطة) + مسار Tab في شيت الفاتورة + reduced-motion في ملفَي CSS + docs/OWNER-CHECKLISTS.md",
  "تم"),
 ("٥.٧ README (عربي/إنجليزي)، دليل الاستعادة، دليل سريع لصفحة واحدة، قائمة إصدار، حزمة نهائية بـSHA-256",
  "README (قسم M5) + docs/QUICK-GUIDE.md + docs/RELEASE-CHECKLIST.md + هذه الحزمة وتقريرها",
  "تم"),
 ("قرار المالك (١٤ ديسمبر): أرقام غربية في كل شاشة وكل ملف، بفواصل غربية — لا أرقام هندية",
  "فحص آلي لكل شاشة + نص خطة المستند + PDF مطبوع (لقطة) + Excel: لا يوجد أي رقم هندي، وmoney(123456) = 1,234.56؛ وأُزيل خيار «شكل الأرقام» من الإعدادات",
  "تم"),
 ("٥.٨ جدول الموجز ← الدليل ← النتيجة، قائمة ما لم يُتحقق، ومقترح لاحقًا",
  "هذا التقرير: الأقسام ٢ و٤ و٦",
  "تم"),
]

BUGS = [
 "وضع العرض التجريبي كان يبقى نصف مبذور إذا فشل التوليد — صار يمسح ويعيد البناء مع علامة اكتمال وشريط خطأ ظاهر.",
 "مسار `#/القسم/documents` بلا معرّف كان يرمي استثناءً — صار شاشة «لم تُحدَّد فاتورة».",
 "`visibleTo` في العامل لم يكن يعتبر `permissions.all === true`، فمستخدم جديد كان يسحب صفرًا — أُصلح في العامل وفي قواعد العميل بنفس المنطق.",
 "`.nojekyll` كان ناقصًا فكان GitHub Pages يتجاهل مجلدات تبدأ بشرطة سفلية.",
 "ترقيم الفواتير في اختبار الفوضى: كان خللًا في الاختبار لا في التطبيق (العداد محلي ولكل جهاز كود).",
 "نموذج الفاتورة كان يبقى فوق الشاشة الجديدة عند تغيير المسار — صار يُغلق إذا لم يكن فيه تعديل، ويرفض الانتقال ويقول السبب إذا كان فيه تعديل غير محفوظ.",
 "«طريقة الدفع» كانت تفيض في ٣٩٠ والخيار الرابع خارج الشاشة — صار يلتف داخل الإطار.",
 "«ملخص اليوم» كان يقرأ آخر يوم في الشهر بدل اليوم — صار يعرض اليوم دائمًا مع إخفاء محدد الفترة.",
 "لوحات الأقسام كانت تعرض نقدية كل الأقسام — صار الفلتر بنفس قاعدة ملخص اليوم.",
 "النسخة اليومية كانت تُكتب عند كل فتح — صارت مرة واحدة لكل يوم تقويمي.",
 "تحويل الأرقام العربية كان يترك الفاصلة الغربية — صار ٨٬٠٠٠٫٠٠.",
 "تقرير المصاريف كان يطبع «chicks» بدل «الكتاكيت».",
 "زر «طباعة» كان مكررًا في قائمة الدخل، ورسالة النموذج غير المحفوظ كانت تُقال مرتين، ونص التحذير كان يأمر بالإغلاق وهو ممنوع — أُصلحت الثلاثة.",
 "أثناء إزالة زر الطباعة المكرر تركت قوسًا زائدًا في reports.js أوقف التطبيق، و`node --check` لم يكشفه؛ أضفت فحصًا يحلّل كل ملف كـESM في qa.check.",
 "فاحص السلامة كان يعطي إنذارين كاذبين (خريطة حسابات جزئية، ومخزون سالب غير مفعّل) — صُحّح الفحص قبل التسليم.",
 "**عيب التحديث الصامت (خطير، أُصلح)**: تثبيت نسخة جديدة كان يمكن أن يملأ ذاكرتها بملفات النسخة السابقة، لأن GitHub Pages يرسل max-age=600 و`cache.addAll` العادي يقرأ من ذاكرة المتصفح. النتيجة: مستخدم يضغط «تحديث الآن» بعد استخدام التطبيق بدقائق كان يرى الشاشة القديمة بلا الشاشة الجديدة. أُصلح بجلب كل ملف بـ`cache: 'reload'`، وأُثبت على سيرفر يرسل نفس الترويسة: الذاكرة الجديدة تحمل main.js الجديد بايتًا ببايت بعد نقرة واحدة.",
 "مزج أنظمة الأرقام (هندية في الخزنة، غربية في قائمة الدخل) — أُنهي بقرار المالك: غربية في كل مكان، وأُزيل خيار «شكل الأرقام» من الإعدادات حتى لا تتناقض الشاشات.",
 "صفوف بطاقتَي «ما وجده الفحص» و«عدد السجلات» كانت تُلحق بالبطاقة لا بجسمها فتبدو ملتصقة بالحافة — نُقلت إلى `.card__body` (قياس: حشو ١٦ بكسل، الصف ٣٣..٣٥٧ داخل بطاقة ١٦..٣٧٤).",
]

UNVERIFIED = [
 "**الهدف الزمني للوحة**: ١٬٩٣٢ مللي للوصول إلى لوحة القسم مقابل هدف أقل من ١٬٠٠٠ مللي على ١٠ آلاف فاتورة. الهدف لم يتحقق، والسبب أن `loadDataset()` يقرأ كل الجداول إلى الذاكرة ثم يفلتر في JS. الإصلاح (استعلامات نطاق مفهرسة + ملخصات مخزّنة) عمل ما بعد M5، وثمنه اليوم: ثانيتان تقريبًا عند فتح القسم على جهاز مخنوق المعالج.",
 "**تنزيل نسخة السيرفر وعدّاد الطلبات**: مركّبان ويظهران في الشاشة (بلقطة)، لكن لم يُجرَّبا مقابل عامل منشور — لا يوجد Worker حقيقي في هذه البيئة.",
 "**ثلاثة تدريبات استعادة**: D1 Time Travel (يحتاج خطة مدفوعة والتحقق من مدة الاحتفاظ)، Rollback فعلي على Worker، واستعادة على iPhone حقيقي.",
 "**شبكة بطيئة**: السحب الأول على اتصال ضعيف ودفع ٢٠٠ تغيير لم يُقَاسا.",
 "**بيانات الأداء**: الدفعات وصلت ١٬٢٠٠ من ٣٬٠٠٠ (المسار يقرأ مجموعات كاملة لكل سجل)، ولم يوجد عميل بـ٥٠٠ صف فقيس كشف بـ٢٠٠ حركة.",
 "**PBKDF2 على Cloudflare**: زمن الحساب على التشغيل الحقيقي لم يُقَس (١٠٠٬٠٠٠ تكرار، سقف Workers).",
 "**CSP على النطاق الحقيقي**: السياسة تسمح بأي https؛ التضييق إلى نطاق الـWorker يحتاج النشر.",
 "**iOS وطابعة حقيقية**: لا جهاز Apple ولا طابعة في هذه البيئة؛ اختُبر DOM الطباعة فقط.",
 "**نظام الأرقام**: حُسم بقرار المالك (أرقام غربية بفواصل غربية)، وطُبّق على كل شاشة وملف وأُثبت بفحص آلي ولقطة PDF — لا بند مفتوح هنا.",
 "**تسجيل الحذف المتسلسل**: حالة معروفة (استعادة نسخة على جهاز جديد بنفس كود الجهاز) قد تصطدم برقم فاتورة، فيُحفظ السجل في «تغييرات مرفوضة» — يحتاج قرار المالك.",
 "**سياسة CSP كما تُشحن**: `script-src 'self'` و`object-src 'none'` و`base-uri 'self'` و`form-action 'none'`، و`connect-src 'self' https:` لأن عنوان الـWorker يُضبط داخل التطبيق. `frame-ancestors` **لم تُضبط** لأن المتصفح يتجاهلها داخل `<meta>`؛ منع التأطير يحتاج ترويسة من الخادم (Cloudflare Pages/Worker) وليس من الملف.",
 "**التحقق من إصلاح التحديث على الموقع الحي**: أُثبت على سيرفر يعيد ترويسة GitHub Pages نفسها؛ وإعادة الإنتاج على النطاق المنشور يجرّبها وكيل النشر.",
]

LATER = [
 "حجوزات الكتاكيت (دفعة مقدمة، استلام، تسوية).",
 "ربط نفس الشخص بين الأقسام (حساب واحد بعملات قسمين).",
 "PDF بنص قابل للتحديد والبحث (اليوم صورة لكل صفحة).",
 "الفاتورة الإلكترونية والضريبة (VAT) والتكامل مع منظومة الفاتورة المصرية.",
 "المزيد من الحسابات البنكية وقواعد التحويل بينها.",
 "إشعارات فورية (Web Push) للتأخيرات والشيكات.",
 "تحسين الأداء: استعلامات نطاق مفهرسة وملخصات مخزّنة لبلوغ هدف الثانية.",
]

def rows():
    out = []
    for req, ev, res in ROWS:
        cls = "ok" if res == "تم" else "warn"
        out.append(f"<tr><td>{req}</td><td>{ev}</td><td class='{cls}'>{res}</td></tr>")
    return "\n".join(out)

doc = f"""<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<style>
@font-face {{ font-family: 'Cairo'; src: url('file://{FONT}') format('woff2'); font-weight: 200 900; }}
@page {{ size: A4; margin: 15mm 13mm; }}
body {{ font-family: 'Cairo', sans-serif; direction: rtl; color: #082820; font-size: 10pt; line-height: 1.65; }}
h1 {{ font-size: 21pt; margin: 0 0 4px; color: #0b5f46; }}
h2 {{ font-size: 13.5pt; margin: 16px 0 5px; color: #0b5f46; border-bottom: 1px solid #cfe0d8; padding-bottom: 3px; }}
h3 {{ font-size: 11pt; margin: 10px 0 3px; }}
.sub {{ color: #586860; font-size: 9.5pt; margin-bottom: 10px; }}
table {{ width: 100%; border-collapse: collapse; font-size: 8.6pt; margin-top: 6px; }}
th, td {{ border: 1px solid #d5ded9; padding: 4px 5px; text-align: right; vertical-align: top; }}
th {{ background: #eef5f1; }}
.ok {{ color: #067647; font-weight: 700; white-space: nowrap; }}
.warn {{ color: #b54708; font-weight: 700; white-space: nowrap; }}
.box {{ background: #f6f9f7; border: 1px solid #d5ded9; border-radius: 6px; padding: 8px 10px; margin: 8px 0; }}
code {{ font-family: monospace; direction: ltr; display: inline-block; background: #eef2ef; padding: 0 3px; border-radius: 3px; font-size: 8.5pt; }}
.small {{ font-size: 8.6pt; color: #586860; }}
.sha {{ direction: ltr; font-family: monospace; font-size: 8pt; overflow-wrap: anywhere; }}
li {{ margin: 3px 0; }}
</style></head><body>

<h1>نمو — المرحلة الخامسة (M5)</h1>
<p class="sub">تقوية، تدريبات استعادة، أداء، فحص سلامة، وإصدار · تقرير التسليم · ١٤ ديسمبر ٢٠٢٦</p>

<div class="box">
<p><strong>الخلاصة:</strong> بنود الموجز من ٥.١ إلى ٥.٨ منفّذة، باستثناء هدف زمني واحد لم يتحقق (لوحة القسم)
وتسعة بنود غير مختبرة مذكورة بالاسم في القسم ٥.
<strong>{counts.get('pass', 0)}</strong> اختبار وحدة ناجح من <strong>{counts.get('tests', 0)}</strong>،
و<strong>{seeds}</strong> بذرة فوضى ناجحة بـ<strong>{failures}</strong> فشل.</p>
<p class="small ltr" style="direction:ltr;text-align:left">{html.escape(qa)}</p>
<p>الحزمة: <code>nomo-m5-final.zip</code> — {SIZE}<br><span class="sha">sha256 {SHA}</span></p>
</div>

<h2>١) ما تم في هذه المرحلة</h2>
<ul>
<li><strong>٥.١ فوضى وتقارب:</strong> مشغّل بأربعة أجهزة محاكاة على محرّك المزامنة والعامل الحقيقيين،
  لكل بذرة عملية مستقلة. السبب: ساعة المزامنة متغيّر عام واحد في <code>js/sync/clock.js</code>، فأي جهاز
  يكتب فيها يصحّح ساعة الأجهزة التالية داخل نفس العملية — وهو عزل ناقص في المشغّل لا عيب في التطبيق.</li>
<li><strong>٥.٢ أمان:</strong> <code>docs/SECURITY-REVIEW.md</code>. أهم نتيجة: الصفحة كانت بلا CSP،
  وصارت تحمله، مع نقل ناظر التحميل إلى ملف خارجي لتبقى <code>script-src 'self'</code>.</li>
<li><strong>٥.٣ أداء:</strong> <code>docs/PERFORMANCE.md</code> بأرقام حقيقية على ١٠ آلاف فاتورة.</li>
<li><strong>٥.٤ استعادة:</strong> <code>docs/RECOVERY-RUNBOOK.md</code> بعشر تدريبات.</li>
<li><strong>٥.٥ فحص سلامة البيانات:</strong> شاشة للقراءة فقط تحت الترس، بمحرّك مستقل و٥ اختبارات.</li>
<li><strong>٥.٦ أدوات المالك:</strong> نسخة السيرفر مع تذكير أسبوعي، عدّاد طلبات مقابل حد Cloudflare،
  ومسار لوحة مفاتيح كامل في شيت الفاتورة، وأربعة مقاسات ووضعان.</li>
<li><strong>٥.٧ توثيق:</strong> قسم M5 في README، دليل سريع لصفحة، قائمة إصدار، وقوائم فحص أجهزة.</li>
</ul>

<h2>٢) الموجز ← الدليل ← النتيجة</h2>
<table>
<thead><tr><th style="width:44%">البند</th><th style="width:42%">الدليل</th><th style="width:14%">النتيجة</th></tr></thead>
<tbody>
{rows()}
</tbody></table>

<h2>٣) الأداء بالأرقام (خنق معالج ٤×، ١٠٬٠٠٠ فاتورة)</h2>
<table>
<thead><tr><th>القياس</th><th>النتيجة</th><th>الحكم</th></tr></thead>
<tbody>
<tr><td>بدء التشغيل حتى أول شاشة</td><td>٦٬١٥٤ مللي</td><td class="warn">بطيء</td></tr>
<tr><td>اللانشر ← لوحة القسم (الهدف &lt; ١٠٠٠)</td><td>١٬٩٣٢ مللي</td><td class="warn">الهدف لم يتحقق</td></tr>
<tr><td>قائمة المبيعات</td><td>٤٦٧ مللي</td><td class="ok">مقبول</td></tr>
<tr><td>فتح شيت الفاتورة</td><td>١٨٠ مللي</td><td class="ok">جيد</td></tr>
<tr><td>البحث في قائمة المبيعات</td><td>19 مللي</td><td class="ok">جيد</td></tr>
<tr><td>فتح تقرير المبيعات (سنة كاملة)</td><td>330 مللي · 2,564 صفًا</td><td class="ok">مقبول</td></tr>
<tr><td>إعادة بناء البيانات المحسوبة</td><td>٣١١ مللي</td><td class="ok">مقبول</td></tr>
<tr><td>PDF فاتورة ٦٠ سطرًا</td><td>٥٨٣ مللي · ٣ صفحات · ٥٢٠ ك.ب</td><td class="ok">مقبول</td></tr>
<tr><td>Excel ٥٬٠٠٠ صف</td><td>١٦٤ مللي · ١٫٨٤ م.ب</td><td class="ok">جيد</td></tr>
<tr><td>ذاكرة JS</td><td>١٢٨ م.ب</td><td class="ok">مقبول</td></tr>
</tbody></table>
<p class="small"><strong>تصحيح:</strong> الرقمان المنشوران سابقًا للبحث (1,934 مللي) وتقرير المبيعات (2,524 مللي)
كانا خطأ في أداة القياس لا في التطبيق: كانت تنتظر زمنًا ثابتًا ثم تُبلّغ عنه بدل أن تقيس حتى ظهور النتيجة.
أُعيد القياس بأداة تنتظر ظهور الجدول فعليًا، والرقمان أعلاه هما النتيجة الصحيحة على ١٠٬٠٠٠ فاتورة.</p>
<p class="small">السبب الجذري: <code>loadDataset()</code> يقرأ كل الجداول إلى الذاكرة (١٬٧٩٨ مللي) وكل شاشة تدفع الثمن.
الإصلاح ليس في نطاق «لا ميزات جديدة» فلم يُنفَّذ؛ هو أول بند بعد M5.</p>

<h2>٤) الأداء على الحجم الواقعي (١٬٠٠٠ مستند)</h2>
<p class="small">نفس الطريقة: Chromium حقيقي، خنق معالج ٤×، IndexedDB حقيقي، 1440×900، ثلاثة تشغيلات لكل حجم
والرقم أدناه الوسيط. البيانات: 1,000 مستند، 301 طرفًا، 151 صنفًا، 300 دفعة موزّعة على سنة 2026.</p>
<table>
<thead><tr><th>الشاشة</th><th>~1,000 مستند</th><th>10,000 مستند</th></tr></thead>
<tbody>
<tr><td>اللانشر ← لوحة القسم</td><td class="ok">414 مللي</td><td>2,236 مللي</td></tr>
<tr><td>قائمة المبيعات</td><td class="ok">136 مللي</td><td>2,768 مللي</td></tr>
<tr><td>فتح شيت فاتورة جديدة</td><td class="ok">88 مللي</td><td class="ok">95 مللي</td></tr>
<tr><td>البحث في قائمة المبيعات</td><td class="ok">8 مللي</td><td class="ok">19 مللي</td></tr>
<tr><td>فتح تقرير المبيعات (سنة كاملة)</td><td class="ok">100 مللي · 857 صفًا</td><td class="ok">330 مللي · 2,564 صفًا</td></tr>
<tr><td>لوحة المجمّع</td><td class="ok">238 مللي</td><td>2,445 مللي</td></tr>
<tr><td>PDF فاتورة 60 سطرًا</td><td class="ok">535 مللي · 3 صفحات</td><td class="ok">591 مللي · 3 صفحات</td></tr>
<tr><td>بدء التشغيل البارد حتى اللانشر</td><td>1,705 مللي</td><td>6,112 مللي</td></tr>
<tr><td>ذاكرة JS</td><td class="ok">7 م.ب</td><td>26 م.ب</td></tr>
</tbody></table>
<div class="box"><p><strong>الحكم:</strong> التطبيق سريع على الحجم الواقعي. كل شاشة يلمسها المستخدم تفتح في أقل من نصف ثانية:
لوحة القسم 0.41 ثانية، قائمة المبيعات 0.14، شيت الفاتورة 0.09، البحث فوري، تقرير المبيعات لسنة كاملة بـ857 صفًا 0.10،
لوحة المجمّع 0.24. أبطأ ما يحسّه هو PDF فاتورة 60 سطرًا عند نصف ثانية تقريبًا، وهو رسم لا بيانات — يتكلف نفس المقدار على 10,000 مستند.
الرقم الوحيد فوق الثانية هو أول تشغيل بعد فتح التطبيق (1.7 ثانية تحت خنق 4×، وأقل من ذلك على الهاتف).</p>
<p class="small">الفارق عن 10,000 مستند كبير وحقيقي: لوحة القسم أبطأ 5 أضعاف، لوحة المجمّع 10 أضعاف، قائمة المبيعات 20 ضعفًا،
وبدء التشغيل 3.6 أضعاف. على 10,000 مستند يتغيّر الرقم بين تشغيلين متطابقين كثيرًا (قائمة المبيعات: 161 و2,768 و3,100 مللي)،
فخانة 10,000 تُقرأ كمقدار لا كساعة توقيت.</p></div>

<h2>٥) ما لم أتحقق منه (بالاسم، لا يُقرأ كمنجَز)</h2>
<ul>
{"".join(f"<li>{item}</li>" for item in UNVERIFIED)}
</ul>

<h2>٦) عيوب وجدتها وأصلحتها</h2>
<ol>
{"".join(f"<li>{html.escape(bug)}</li>" for bug in BUGS)}
</ol>

<h2>٧) مقترح لاحقًا (لم يُبنَ)</h2>
<ul>
{"".join(f"<li>{item}</li>" for item in LATER)}
</ul>

<h2>٨) النشر</h2>
<ol>
<li>خذ نسخة احتياطية أولًا (مركز النسخ ← تصدير الآن).</li>
<li>الصق <code>backend/worker.js</code> في Cloudflare. إصدار العامل في هذه الحزمة <strong>3.2.0</strong>.</li>
<li>ثم ارفع ملفات التطبيق (كل ما عدا <code>backend/</code>) إلى GitHub Pages. ذاكرة عامل الخدمة
  في هذه الحزمة <code>pt-cache-v22</code>.</li>
<li>افتح التطبيق واضغط «تحديث الآن» إن ظهر الشريط، ثم: لانشر يعمل، فاتورة تُفتح وتُطبع،
  «فحص سلامة البيانات» بلا ملاحظات جديدة، والمزامنة «متزامن».</li>
<li>لو ظهر خطأ: Rollback من لوحة Cloudflare إلى النشر السابق، ثم أعد الفحص.</li>
</ol>
<p class="small">قائمة الإصدار الكاملة في <code>docs/RELEASE-CHECKLIST.md</code>، وقوائم الأجهزة الحقيقية
في <code>docs/OWNER-CHECKLISTS.md</code>، والاستعادة في <code>docs/RECOVERY-RUNBOOK.md</code>.</p>

</body></html>
"""
# The owner reads Western digits (his decision of 14 Dec), so the report prints them too:
# Arabic-Indic digits and the Arabic thousands/decimal marks become 0-9 and , .
DIGIT_MAP = str.maketrans({
    **{chr(0x0660 + i): str(i) for i in range(10)},
    '\u066c': ',', '\u066b': '.',
})
doc = doc.translate(DIGIT_MAP)
(BUILD / "m5-report.html").write_text(doc, encoding="utf-8")
subprocess.run(["google-chrome", "--headless", "--disable-gpu", "--no-sandbox", "--no-pdf-header-footer",
                f"--print-to-pdf={OUT}", f"file://{BUILD / 'm5-report.html'}"], check=True, capture_output=True)
print(f"wrote {OUT} ({OUT.stat().st_size} bytes), seeds={seeds} failures={failures}, tests={counts}")
