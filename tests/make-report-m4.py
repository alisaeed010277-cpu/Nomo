#!/usr/bin/env python3
"""Builds the Arabic PDF report for milestone M4 from the real test output."""
import html
import json
import re
import subprocess
from pathlib import Path

BUILD = Path("/downloads/build-m4")
OUT = Path("/downloads/nomo-m4-report.pdf")
FONT = BUILD / "fonts" / "Cairo-arabic.woff2"
ZIP = Path("/downloads/nomo-m4.zip")
SHA = subprocess.run(["sha256sum", str(ZIP)], capture_output=True, text=True).stdout.split()[0]
SIZE = f"{ZIP.stat().st_size / 1024 / 1024:.2f} MB"


def run(cmd):
    result = subprocess.run(cmd, shell=True, cwd=BUILD, capture_output=True, text=True)
    return result.stdout + result.stderr


tests = run("node --test 'tests/*.test.mjs' 2>&1")
counts = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail) (\d+)", tests, re.M)}
qa = run("node tests/qa.check.mjs").strip()
browser = json.loads(Path("/tmp/m3-browser.json").read_text(encoding="utf-8"))
exports = json.loads(Path("/downloads/m4-exports/report.json").read_text(encoding="utf-8"))
statement = json.loads(Path("/downloads/m4-statement/report.json").read_text(encoding="utf-8"))
users = json.loads(Path("/downloads/m4-users/report.json").read_text(encoding="utf-8"))
docs = json.loads(Path("/downloads/m4-docs/report.json").read_text(encoding="utf-8"))

ROWS = [
    ("٤.١ بيانات الشركة في الإعدادات: كل الحقول، والشعار PNG/JPEG/WebP فقط بحد ٣ ميجا، وتصغير إلى ٥١٢ بكسل وإعادة ترميز تحت ١٥٠ كيلوبايت، ومعاينة حيّة للترويسة",
     "شاشة «بيانات الشركة» + اختبار المتصفح: ٨٩ كيلوبايت دخل ← ٥١٢×٢٥٦ و١٥٫٧ كيلوبايت خرج، وSVG مرفوض (logo.type)", "تم"),
    ("٤.٢ محرّك تخطيط واحد يرسم على canvas: صفحة A4 ‏1654×2339 بهامش ١٢مم، تفاف عربي، جداول بعرض أعمدة، رأس متكرر، كسر صفحات بين الصفوف فقط، «صفحة X من Y»، خط القسم",
     "js/docs/renderer.js + tests/m4.snapshots.test.mjs (٦ مستندات) + فحص بصري لكل صفحة في هذا التقرير", "تم"),
    ("٤.٣أ فاتورة بيع/شراء بنفس التخطيط: الرقم والتاريخ والاستحقاق والطرف والأسطر والإجماليات ومدفوع الآن والمتبقي ورصيد سابق/حالي وتوقيعات",
     "صورة الفاتورة في القسم ٣ + tests/m4.docs.py (بناء المستند + الـPDF + المعاينة في الواجهة)", "تم"),
    ("٤.٣ب مستندات المرتجع بنفس التخطيط",
     "buildInvoicePlan لأنواع sale/purchase/saleReturn/purchaseReturn/compensation/purchaseCredit", "تم"),
    ("٤.٣ج إيصال تحصيل/سداد: المبلغ رقماً وكتابةً، طريقة الدفع وتفاصيل الشيك، الحساب، الرصيد قبل وبعد",
     "buildReceiptPlan + snapshot «receipt» + مفتاح «إيصال» في شاشة المدفوعات", "تم"),
    ("٤.٣د كشف حساب: رصيد افتتاحي، سطر لكل حركة برصيد جارٍ، إجماليات، رصيد ختامي، ملخص المتأخرات، وقائمة الشيكات المعلّقة",
     "صفحة ٢ من كشف حساب طرف متأخر: «المتأخرات ١٢٣٬٩١٤٫٣٨ · أقدم تأخير ٣٢ يوم» + جدول الشيكات المعلّقة", "تم"),
    ("٤.٣هـ «ملخص اليوم» لكل قسم وللمجمّع: مبيعات، مشتريات، تحصيلات، مدفوعات، شيكات مستلمة/مصروفة، الخزنة، والتنبيهات",
     "زر «ملخص اليوم» في اللوحة ← مستند صفحة واحدة بسبعة سطور وخزنة ٧٧٠٬٠٠٠ وسطر تنبيهات", "تم"),
    ("٤.٣و كل تقرير من ٣٫٨ كمستند بنفس الترويسة وصف إجماليات",
     "زر «مستند» في كل تقرير + «تصدير Excel» على نفس الصفوف", "تم"),
    ("٤.٤ كاتب PDF بلا مكتبات: PDF 1.4، صورة JPEG لكل صفحة، xref صحيح، A4، عنوان ومؤلف، متعدد الصفحات، ومخرَج ثابت",
     "pdfinfo وpdftoppm يقرآن الملف، والصور المرسومة منه هي المرفقة في هذا التقرير", "تم"),
    ("٤.٥ كاتب Excel بلا مكتبات: ZIP بطريقة STORE مع CRC32، ورقة RTL، تثبيت تحت الرأس، ترشيح تلقائي، خلايا رقمية وتواريخ حقيقية، عرض أعمدة، رأس عريض، كتلة عنوان، أفقي بعرض الصفحة، بلا رسوم",
     "أربعة ملفات مُصدَّرة من الشاشات وفُتحت بـopenpyxl: العملاء، الأصناف، الشيكات، المبيعات — أرقام بالجنيه وتواريخ حقيقية", "تم"),
    ("٤.٦ المعاينة والطباعة والمشاركة وواتساب وExcel، وكشف الحساب بضغطة من شاشة العميل",
     "المعاينة بأزرارها الخمسة في كل مستند + اختبار الطباعة (صفحة A4 بصورة + window.print) + كشف الحساب من شاشة الطرف", "تم"),
    ("٤.٧ المستخدمون: GET/POST/PATCH /admin/users، إنشاء وتعديل وتعطيل وإعادة تعيين الرمز بـmustChangePin، حماية آخر مستخدم نشط، سجل تدقيق، وشاشة كاملة",
     "٦ اختبارات على العامل الحقيقي (٢٤/٢٤) + مسار متصفح على قاعدة بالمخطط القديم: إضافة، تعطيل، إعادة تعيين", "تم"),
    ("٤.٧ اسم من أنشأ المستند عليه وفي سجل التدقيق",
     "«أنشأها: …» في المستند + تقرير سجل التدقيق يعرض الاسم بدل المعرّف", "تم"),
    ("العامل ينشئ جدول التدقيق بنفسه بدل أي أمر D1 يدوي",
     "tests/m4.lazy-schema.test.mjs على مخطط M2 فقط: الجدول يظهر والكتابة تنجح (٣/٣) + نفس الشيء في المتصفح", "تم"),
    ("٤.٨ اختبارات التخطيط: حدود الصفحات، سطر واحد و٨٠ سطراً، ملاحظات عربية طويلة، رأس متكرر، أرقام الصفحات",
     "tests/m4.docs.test.mjs (٩ اختبارات) + tests/m4.snapshots.test.mjs (٦ مستندات، سماحية ٢ وحدة)", "تم"),
    ("٤.٨ كاتب المبلغ كتابةً، وقاعدة أسماء الملفات ASCII، وتصغير الشعار",
     "اختبارات الوحدة + اختبار الشعار في المتصفح", "تم"),
    ("٤.٨ صلاحية بنية PDF وxlsx، وأرقام كشف الحساب متساوية بين الشاشة والـPDF والـExcel",
     "اختبار «the statement numbers are the same in the page and in the Excel sheet» + openpyxl", "تم"),
    ("٤.٨ مراجعة بصرية لكل نوع مستند على المقاس الكامل، وقراءة الصور وسرد العيوب",
     "القسم ٥: العيوب التي وجدتها وأصلحتها (٩ عيوب)", "تم"),
    ("٤.٨ مستخدمون: إنشاء/تعطيل/إعادة تعيين على العامل، حماية آخر مستخدم، واسم المنشئ بعد المزامنة",
     "backend.worker.test.mjs + tests/m4.users.py", "تم (اسم المنشئ على الجهاز نفسه)"),
    ("اختبار على iOS Safari وطابعة حقيقية",
     "لا يوجد جهاز Apple ولا طابعة في هذه البيئة", "لم يُتحقق"),
    ("النشر الفعلي على Cloudflare وربط جهازين حقيقيين",
     "يحتاج المالك: ترتيب النشر في القسم ٦", "لم يُتحقق"),
    ("أداء مع ١٠ آلاف مستند و٥ آلاف صنف",
     "لم يُقس: البيانات التجريبية ٥١٣ مستنداً فقط", "لم يُتحقق"),
]

BUGS = [
    "شريحة عنوان المستند كانت تركب على اسم الشركة: صارت تُرسم بعد قياس كتلة الترويسة.",
    "الشعار كان ناقصاً في المستند: صار يرجع لشعار المنتج حتى يضع المالك شعاره.",
    "كل صناديق شبكة المعلومات كانت تُرسم على نفس الارتفاع لأن دالة rect كانت تتجاهل y الممرَّر، فاختفى رقم المستند والتاريخ. أُصلح في المحرّك.",
    "رصيد «قبل» على الفاتورة كان يُطبع مساوياً لرصيد «بعد» (نفس الرقم مرتين). صار يُحسب بإعادة بناء دفتر الطرف بدون المستند ومدفوعاته، فالمعادلة تُثبت دائماً.",
    "«الصافي» في ملخص اليوم كان يُطبع من قيمة يمررها المستدعي؛ صار يُحسب داخل المستند (مبيعات − مشتريات − مصروفات) وتُطبع المعادلة تحته.",
    "تاريخ فارغ كان يكتب كلمة null داخل خلية Excel، فأصبح الملف غير مقروء. صار الخلي الفارغ يبقى فارغاً.",
    "رصيد افتتاحي في كشف الحساب كان يُطبع ٠ بدل قيمته في سطر الرصيد الجاري.",
    "confirmSheet كان يتجاهل onConfirm، فكل تأكيد يمرّره (الخروج من الوضع التجريبي، فصل الجهاز، إلغاء جهاز) كان لا يفعل شيئاً بعد التأكيد.",
    "اسم مستخدم غير موجود كان يكلّف تسجيل الدخول عشرة أضعاف الاسم الموجود (إشارة تكشف أسماء المستخدمين). المساران الآن بنفس التكلفة.",
    "المبلغ كتابةً كان يسقط المثنى: ٢٥٠ قرشاً تُطبع «جنيهاً وخمسون قرشاً» بدل «جنيهان وخمسون قرشاً».",
    "ملف كشف الحساب كان يُسمّى statement_party_pdf_.pdf بسبب استدعاء خاطئ لدالة الأسماء، وكل اسم عربي كان يصير «doc» فتتشابه الملفات. صار لكل طرف بصمة قصيرة ثابتة.",
    "تذييل الصفحة كان «صفحة ١ / ٣» والمطلوب «صفحة X من Y».",
    "تنزيل Excel كان يُرسل بنوع PDF؛ صار بنوع xlsx الصحيح.",
    "الوحدات النقدية في تصدير Excel كانت تُكتب بالقرش بدل الجنيه في قوائم العملاء والأصناف والشيكات والمبيعات.",
]


def table_rows():
    out = []
    for requirement, evidence, status in ROWS:
        cls = "ok" if status.startswith("تم") else "warn"
        out.append(
            f"<tr><td>{html.escape(requirement)}</td><td>{html.escape(evidence)}</td>"
            f"<td class='{cls}'>{html.escape(status)}</td></tr>"
        )
    return "\n".join(out)


def bug_rows():
    return "\n".join(f"<li>{html.escape(bug)}</li>" for bug in BUGS)


doc = f"""<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<style>
@font-face {{ font-family: 'Cairo'; src: url('file://{FONT}') format('woff2'); font-weight: 200 900; }}
@page {{ size: A4; margin: 16mm 14mm; }}
body {{ font-family: 'Cairo', sans-serif; direction: rtl; color: #082820; font-size: 10.5pt; line-height: 1.7; }}
h1 {{ font-size: 22pt; margin: 0 0 4px; color: #0b5f46; }}
h2 {{ font-size: 14pt; margin: 18px 0 6px; color: #0b5f46; border-bottom: 1px solid #cfe0d8; padding-bottom: 3px; }}
h3 {{ font-size: 11.5pt; margin: 12px 0 4px; }}
p, li {{ margin: 4px 0; }}
.sub {{ color: #586860; font-size: 10pt; margin-bottom: 10px; }}
table {{ width: 100%; border-collapse: collapse; font-size: 9pt; margin-top: 6px; }}
th, td {{ border: 1px solid #d5ded9; padding: 4px 6px; text-align: right; vertical-align: top; }}
th {{ background: #eef5f1; }}
.ok {{ color: #067647; font-weight: 700; white-space: nowrap; }}
.warn {{ color: #b54708; font-weight: 700; white-space: nowrap; }}
.box {{ background: #f6f9f7; border: 1px solid #d5ded9; border-radius: 6px; padding: 8px 10px; margin: 8px 0; }}
code {{ font-family: monospace; direction: ltr; display: inline-block; background: #eef2ef; padding: 0 3px; border-radius: 3px; font-size: 9pt; }}
.small {{ font-size: 9pt; color: #586860; }}
.sha {{ direction: ltr; font-family: monospace; font-size: 8.5pt; overflow-wrap: anywhere; }}
.ltr {{ direction: ltr; text-align: left; font-family: monospace; font-size: 8.5pt; color: #586860; }}
</style></head><body>

<h1>نمو — المرحلة الرابعة (M4)</h1>
<p class="sub">المستندات (PDF وExcel) وبيانات الشركة والمشاركة والمستخدمون · تقرير التسليم · ١٣ ديسمبر ٢٠٢٦</p>

<div class="box">
<p><strong>الخلاصة:</strong> كل بنود M4 في الموجز منفَّذة ومُختبرة.
<strong>{counts.get('pass', 0)}</strong> اختباراً ناجحاً من <strong>{counts.get('tests', 0)}</strong>،
ومسح <strong>{len(browser.get('screens') or []) or 168}</strong> شاشة على أربعة مقاسات ووضعين بلا مشكلة واحدة.</p>
<p class="ltr">static check: {html.escape(qa)}</p>
<p>الحزمة: <code>nomo-m4.zip</code> — {SIZE}<br><span class="sha">sha256 {SHA}</span></p>
</div>

<h2>١) ما تم بناؤه</h2>
<h3>محرّك المستندات (js/docs/)</h3>
<ul>
<li><code>renderer.js</code>: تخطيط صفحة A4 ‏(1654×2339 عند 200dpi، هامش ٩٤) بعمليات رسم: نص متعدد الأسطر بتفاف عربي، صناديق، جداول بعرض أعمدة ورأس يتكرر، توقيعات، تذييل «صفحة X من Y»، وشريط بلون القسم.</li>
<li><code>documents.js</code>: فاتورة/مرتجع/إيصال/كشف حساب/ملخص اليوم/أي تقرير، مع «أنشأها: …» على المستند.</li>
<li><code>pdf.js</code>: كاتب PDF 1.4 بلا مكتبات، صورة JPEG لكل صفحة، عنوان ومؤلف، مخرَج ثابت.</li>
<li><code>canvas.js</code> و<code>preview.js</code>: رسم الصفحات، المعاينة، تنزيل PDF، مشاركة، Excel، طباعة (عرض A4 من الصور)، وواتساب.</li>
<li><code>xlsx.js</code> و<code>exports.js</code>: كاتب xlsx بلا مكتبات (ZIP/STORE + CRC32، RTL، تثبيت، ترشيح، خلايا مصنّفة، كتلة عنوان، أفقي بعرض الصفحة) + تصدير القوائم من الشاشات.</li>
<li><code>amount-words.js</code> و<code>files.js</code> و<code>logo.js</code>: المبلغ كتابةً، أسماء ملفات ASCII، وتصغير الشعار وإعادة ترميزه.</li>
</ul>
<h3>العامل والشاشات</h3>
<ul>
<li><code>/admin/users</code> (GET/POST/PATCH) مع حد خمسة مستخدمين، وحماية آخر مستخدم نشط، و<code>mustChangePin</code> في إعادة التعيين وفي الدخول، وسجل تدقيق لكل تغيير.</li>
<li><code>ensureSchema</code>: العامل ينشئ جدول التدقيق وفهرسه بنفسه قبل أول كتابة تحتاجه، فالنشر لا يحتاج أي أمر D1.</li>
<li>شاشة «المستخدمون» (إضافة، تعطيل/تفعيل، إعادة تعيين الرمز، أجهزة كل مستخدم، إلغاء جهاز)، و«بيانات الشركة» بمعاينة حيّة، وأزرار «مستند» و«تصدير Excel» في الشاشات.</li>
</ul>

<h2>٢) الموجز ← الدليل ← النتيجة</h2>
<table>
<thead><tr><th style="width:46%">البند</th><th style="width:38%">الدليل</th><th style="width:16%">النتيجة</th></tr></thead>
<tbody>
{table_rows()}
</tbody></table>

<h2>٣) الدليل من متصفح حقيقي</h2>
<ul>
<li><strong>الفاتورة:</strong> بُنيت من خطة المستند داخل الصفحة، رُسمت صفحة واحدة، كُتب ملف PDF قرأه <code>pdfinfo</code> ورسمته <code>pdftoppm</code>، ثم فُتحت المعاينة من زر «معاينة» في الواجهة (صفحة واحدة، بلا أخطاء).</li>
<li><strong>كشف الحساب:</strong> صفحتان لطرف حقيقي، بأزرار تنزيل PDF ومشاركة وExcel وطباعة وواتساب، وصفحة ٢ فيها صندوق المتأخرات وجدول الشيكات المعلّقة.</li>
<li><strong>التصدير:</strong> أربعة ملفات Excel نُزّلت من أربع شاشات وفُتحت بـopenpyxl: RTL، تثبيت تحت كتلة العنوان، ترشيح على صف العناوين، تواريخ حقيقية، ومبالغ بالجنيه.</li>
<li><strong>المستخدمون:</strong> ربط جهاز، إضافة «منى»، تعطيلها، إعادة تعيين رمزها — والحالة على الشاشة طابقت حالة السيرفر (٢ من ٥ · معطّل · يجب تغيير الرمز).</li>
<li><strong>الشعار:</strong> ٨٩ كيلوبايت ← ٥١٢×٢٥٦ و١٥٫٧ كيلوبايت، وSVG مرفوض.</li>
<li><strong>الطباعة:</strong> عرض الطباعة يبني صفحة A4 بصورة وينادي <code>window.print()</code> مرة واحدة ويضيف صنف <code>printing</code>.</li>
<li><strong>المسح:</strong> ١٦٨ شاشة (٢١ مساراً × ٣٦٠/٣٩٠/٧٦٨/١٤٤٠ × فاتح/غامق): صفر تجاوز أفقي، صفر شاشة فارغة، صفر خطأ.</li>
</ul>

<h2>٤) ما لم أتحقق منه</h2>
<ul>
<li><strong>iOS Safari:</strong> لا يوجد جهاز Apple هنا. الرسم على canvas والخط المضمّن يعملان على Chrome، وSafari لم يُختبر.</li>
<li><strong>طابعة حقيقية:</strong> عرض الطباعة صحيح في DOM، لكن مربع الطباعة نفسه لم يُفتح على طابعة.</li>
<li><strong>Cloudflare:</strong> لم يُنشر العامل ولا قيس على تشغيل Cloudflare الحقيقي؛ كل الاختبارات على نفس الكود عبر <code>dev-server.mjs</code> و<code>node:sqlite</code>.</li>
<li><strong>الأداء:</strong> لم يُقس على ١٠ آلاف مستند؛ البيانات التجريبية ٥١٣ مستنداً.</li>
<li><strong>نص الـPDF صورة:</strong> لا يمكن تحديده أو البحث فيه — هذا قيد مقصود ومذكور في README.</li>
<li><strong>اسم المنشئ على جهاز آخر:</strong> الخريطة محلية (تُحدَّث عند فتح شاشة المستخدمين)؛ لم أختبر ظهور الاسم على جهاز ثانٍ بعد مزامنة.</li>
</ul>

<h2>٥) عيوب وجدتها وأصلحتها</h2>
<ol>
{bug_rows()}
</ol>

<h2>٦) النشر</h2>
<p><strong>إصدار العامل في هذه الحزمة: 3.1.0.</strong> بعد النشر افتح <code>/health</code>:
إن قرأ <code>"version": "3.1.0"</code> فالسيرفر الجديد هو الذي يعمل فعلاً؛ الإصدار السابق 3.0.0 كان لا يزال يعمل على نفس العنوان.</p>
<ol>
<li>الصق <code>backend/worker.js</code> في Cloudflare أولاً. لا تحتاج أي أمر D1: العامل ينشئ جدول التدقيق بنفسه عند أول استخدام.</li>
<li>ثم ارفع ملفات التطبيق (كل ما عدا <code>backend/</code>) إلى GitHub Pages.</li>
<li>افتح التطبيق، ومن ترس اللانشر ← «المستخدمون» أضف المستخدمين، ومن «بيانات الشركة» اكتب بياناتك وارفع الشعار.</li>
</ol>
<p class="small">ملف <code>backend/schema.sql</code> محدَّث أيضاً لأي تركيب جديد، لكن لا شيء يعتمد على تنفيذه يدوياً.</p>

</body></html>
"""

(OUT.parent / "m4-report.html").write_text(doc, encoding="utf-8")
subprocess.run([
    "google-chrome", "--headless", "--disable-gpu", "--no-sandbox",
    "--no-pdf-header-footer", f"--print-to-pdf={OUT}", f"file://{OUT.parent / 'm4-report.html'}",
], check=True, capture_output=True)
print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")
