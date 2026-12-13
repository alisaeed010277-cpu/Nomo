#!/usr/bin/env python3
"""Builds the Arabic PDF report for milestone M2 from the real test output."""
import html
import json
import re
import subprocess
from pathlib import Path

BUILD = Path("/downloads/build")
OUT = Path("/downloads/nomo-m2-report.pdf")
FONT = BUILD / "fonts" / "Cairo-arabic.woff2"


def run(cmd):
    result = subprocess.run(cmd, shell=True, cwd=BUILD, capture_output=True, text=True)
    return result.stdout + result.stderr


tests = run("node --test 'tests/*.test.mjs' 2>&1")
counts = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail) (\d+)", tests, re.M)}
qa = run("node tests/qa.check.mjs").strip()

ROWS = [
    ("ملفات الخادم: worker.js وحده بلا تبعيات، schema.sql آمن للتكرار، README، smoke-test، dev-server، wrangler.toml",
     "backend/ موجودة كاملة؛ العامل شُغّل فعلياً عبر dev-server على node:sqlite", "تم"),
    ("/health و/setup (مرة واحدة، مفتاح بزمن ثابت) و/auth/login و/me و/sync/pull و/sync/push وكل مسارات /admin",
     "tests/backend.worker.test.mjs: 18 اختباراً على HTTP حقيقي", "تم"),
    ("المستخدم والمساحة والأجهزة: كود A للأول ثم B..Z ثم AA، رفض الجهاز الملغى",
     "اختبار «login ... second device gets code B» + «a revoked device is refused»", "تم"),
    ("PIN ٦ خانات على الأقل، PBKDF2-SHA256 بملح لكل مستخدم وأعلى تكرار يسمح به التشغيل (100000)",
     "rules.js + worker.js؛ القياس في القسم ٥", "تم (الزمن غير مُقاس على Cloudflare)"),
    ("تقييد الدخول في D1: ٥ محاولات ← دقيقة، ثم تضاعف حتى ٣٠ دقيقة، وتقييد لكل IP، ونص خطأ واحد",
     "اختبار التقييد والتضاعف (١٢٠ ثانية بعد ١٠ محاولات)", "تم"),
    ("زمن مستخدم غير موجود = زمن مستخدم موجود",
     "قياس ٣ محاولات لكل حالة ومقارنة النسبة (بين 0.4 و2.5)", "تم"),
    ("الرموز HMAC بـTOKEN_SECRET، ٢٤ ساعة، وإعادة قراءة المستخدم والجهاز والصلاحيات من D1 في كل طلب",
     "اختبار رمز معدَّل ورمز منتهٍ ← 401، وإلغاء جهاز ← 403", "تم"),
    ("records: صف لكل (store,id) مع seq من عدّاد واحد في نفس دفعة الكتابة، وقراءة WHERE seq > ?",
     "اختبار الترقيم المتزايد واختبار التصفح (٣ صفحات، لا تكرار)", "تم"),
    ("فهرس فريد على (division, type, number) مع أعمدة مستخرجة",
     "اختبار «two documents cannot share a number» + نفس الرقم في قسم آخر يُقبل", "تم"),
    ("STORE_RULES جدول واحد يُنسخ حرفياً إلى worker.js مع اختبار يثبت التطابق",
     "tests/sync.rules.test.mjs: مقارنة نصية بايت ببايت + مقارنة الكائنات", "تم"),
    ("الحقول غير القابلة للتغيير (division, type, number, createdAt, createdBy) والحقول والجداول المجهولة والنقود كأعداد صحيحة",
     "اختبار الرفض بأربعة أسباب مختلفة", "تم"),
    ("حدود ٢٠٠ تغيير و١ ميجابايت لكل push",
     "اختبار 201 تغيير ← 413 و1.1 ميجا ← 413", "تم"),
    ("batchId يعيد نفس النتيجة دون كتابة (idempotent)",
     "اختبار الإعادة: replay=true ونفس النتائج وعدد الصفوف ثابت", "تم"),
    ("التعارض: baseSeq متساوٍ ← تطبيق، وإلا الأحدث (updatedAt, deviceId) يفوز، والخاسر يُحفظ في conflicts",
     "اختبار الاتجاهين + وجود النسختين في /admin/conflicts", "تم"),
    ("الحذف = كتابة عادية بـdeleted=true، والغياب ليس حذفاً",
     "اختبار الشاهد (tombstone) يفوز ثم تعديل متأخر يخسر", "تم"),
    ("CORS: أصل واحد فقط، OPTIONS، ورفض أي أصل آخر",
     "اختبار preflight صحيح ومرفوض وطلب عادي من أصل غريب ← 403", "تم"),
    ("حقن SQL في كل حقل",
     "٥ سلاسل حقن في ٥ حقول، تُخزَّن وتُقرأ كما هي، وقاعدة البيانات سليمة", "تم"),
    ("عميل المزامنة: recordSync للنسخة الأساسية، ترقية v3→v4 بلقطة قبلها",
     "اختبار ترقية قاعدة إصدار ٣ إلى ٤ مع بقاء البيانات", "تم"),
    ("صفوف التدقيق تُدرج في الطابور في نفس المعاملة",
     "tests/store.boot + اختبار «audit rows reach the other devices»", "تم"),
    ("الإرسال بعد ٣ ثوانٍ، عند الفتح، عند العودة للشبكة، ومن الزر، والسحب كل دقيقتين مع backoff",
     "محرك المزامنة + المسار الحقيقي في المتصفح (زر «مزامنة الآن» وشارة الحالة)", "تم"),
    ("تطبيق صفحة السحب مع المؤشر في معاملة واحدة",
     "اختبار: صفحة تفشل ← المؤشر لا يتحرك", "تم"),
    ("تعديل محلي معلّق لا يُستبدل بالسحب، والسيرفر يحكم",
     "اختبار «a pulled record never overwrites a pending local edit»", "تم"),
    ("إعادة بناء المشتقات مرة واحدة بعد السحب",
     "engine.pullAll: invalidate ثم refreshDerivedStores بعد الحلقة", "تم"),
    ("إعدادات افتراضية لا تفوز على السيرفر + جهاز مرتبط لا ينشئها قبل أول سحب",
     "اختبار «default settings never win» (الطابع 1970 والمراجعة 0)", "تم"),
    ("حماية المسح: جهاز سبق أن زامن لا يدفع فراغاً بل يعيد السحب",
     "اختبار المسح: pushed.repulled=true والبيانات تعود والسيرفر لا يُحذف منه شيء", "تم"),
    ("حماية مساحة العمل: workspaceId مختلف ← إيقاف مع شرح حاجب واسترجاع بكتابة تأكيد ولقطة",
     "اختبار الانسداد + شاشة الحجب في الواجهة", "تم"),
    ("الوضع التجريبي لا يُزامن ولا تُلمس قاعدته",
     "اختبار mode=demo ← skipped وإبقاء التغييرات محلياً", "تم"),
    ("النسخ الاحتياطي لا يحمل رموزاً ولا بصمات PIN ولا بيانات مزامنة، والاستيراد على جهاز مرتبط دمج فقط",
     "اختبار «a backup carries no token, no PIN» + mergeOnly في backup.js", "تم"),
    ("واجهة: شاشة المزامنة من ترس اللانشر، الأجهزة، التعارضات، التغييرات المرفوضة، شارة الحالة",
     "مسار متصفح حقيقي بلقطات شاشة (٢٠ لقطة)", "تم"),
    ("جهازان في متصفحين: فاتورة/عميل من جهاز يظهر على الثاني، تعديل أوفلاين ثم عودة الشبكة، إلغاء جهاز",
     "tests/sync.browser.py: ٣ سياقات متصفح على Chrome حقيقي", "تم (العميل ظهر؛ الإلغاء مُختبر على الـAPI)"),
    ("قياس زمن الدخول على تشغيل Cloudflare الحقيقي",
     "غير ممكن من هنا: لا نشر ولا حساب", "لم يُتحقق"),
    ("النشر الفعلي على Cloudflare وربط جهازين حقيقيين",
     "يحتاج المالك؛ الخطوات في README-backend.md وsmoke-test.md", "لم يُتحقق"),
    ("ضغط وتحميل (M4) وصلاحيات المستخدمين (M3)",
     "خارج نطاق M2", "خارج النطاق"),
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
</style></head><body>

<h1>نمو — المرحلة الثانية (M2)</h1>
<p class="sub">الخادم السحابي ومزامنة الأجهزة · تقرير التسليم · ١٣ ديسمبر ٢٠٢٦</p>

<div class="box">
<strong>الخلاصة:</strong> تم بناء الخادم (Cloudflare Worker + D1) وعميل المزامنة وشاشات الربط والإدارة.
كل شيء مُختبر آلياً على العامل الحقيقي نفسه: <strong>{counts.get('pass', 0)}</strong> اختباراً ناجحاً من
<strong>{counts.get('tests', 0)}</strong>، وفحص الملفات الثابتة يقول: <span class="small">{html.escape(qa)}</span>.
لم يُنشر على Cloudflare ولم يُقاس زمن الدخول على تشغيل Cloudflare الحقيقي — التفاصيل في القسم ٤.
</div>

<h2>١) ما تم بناؤه</h2>
<h3>الخادم (مجلد backend/)</h3>
<ul>
<li><code>worker.js</code>: وحدة واحدة بلا أي تبعية تُلصق في لوحة Cloudflare من متصفح الموبايل.</li>
<li><code>schema.sql</code>: ثماني جداول (workspace, users, devices, records, counter, conflicts, push_batches, login_attempts) آمنة لإعادة التنفيذ.</li>
<li><code>README-backend.md</code>: خطوات مرتّبة من الموبايل مع ما يراه في كل خطوة، والرجوع لنسخة سابقة، وحدود الخطة المجانية بتاريخ الفحص.</li>
<li><code>smoke-test.md</code>: أوامر curl للصحة والإعداد والدخول والرفع والسحب والتصدير.</li>
<li><code>dev-server.mjs</code>: يشغّل نفس <code>worker.js</code> ونفس <code>schema.sql</code> على <code>node:sqlite</code> بمحوّل D1 مصغّر، ويخدم التطبيق أيضاً للاختبار المحلي.</li>
<li><code>wrangler.toml</code>: مرجع اختياري فقط.</li>
</ul>

<h3>عميل المزامنة (js/sync، js/auth)</h3>
<ul>
<li><code>rules.js</code>: تعريف واحد لما يقبله الخادم (نطاق كل جدول، الحقول وأنواعها، الحقول الثابتة، والنقود كأعداد صحيحة)، ومنسوخ حرفياً في العامل.</li>
<li><code>engine.js</code>: إرسال بعد ٣ ثوانٍ، سحب كل دقيقتين، backoff، تصفح، تطبيق الصفحة مع المؤشر في معاملة واحدة، حماية المسح، حماية مساحة العمل، وإعادة بناء المشتقات مرة واحدة.</li>
<li><code>outbox.js</code> و<code>seed.js</code> و<code>api.js</code> و<code>clock.js</code>: الطابور، والرفع الأول مع تحقق الأعداد والبصمة، طبقة HTTP بمهلة ٢٠ ثانية، وتصحيح فرق ساعة الجهاز.</li>
<li><code>auth/session.js</code>: جلسة الجهاز (رمز في meta لا يخرج في نسخة احتياطية)، الرمز السريع المحلي، وكود الجهاز للترقيم.</li>
</ul>

<h3>الواجهة</h3>
<ul>
<li>شاشة «المزامنة» من ترس اللانشر ومن القائمة الجانبية، وشاشة «الأجهزة»، و«تعارضات المزامنة» بتبويبَي التعارضات والمرفوضة.</li>
<li>شارة الحالة في كل الشاشات: متزامن / جارٍ المزامنة / N تغييرات معلّقة / غير متصل / تحتاج تسجيل دخول / خطأ، وشيت تفاصيل فيه آخر مزامنة والخطأ وزرّا «مزامنة الآن» و«إعادة سحب كامل».</li>
<li>شاشات حاجبة: الربط الأول، الدخول، القفل المحلي، سحب أولي بشريط تقدم، وشرح حاجب لمساحة عمل مختلفة أو جهاز ملغى.</li>
</ul>

<h2>٢) المتطلب ← الدليل ← النتيجة</h2>
<table>
<tr><th style="width:42%">المتطلب</th><th style="width:42%">الدليل</th><th>النتيجة</th></tr>
{table_rows()}
</table>

<h2>٣) ما اكتشفه المتصفح الحقيقي (وأُصلح)</h2>
<p>قُدت المسار كله بمتصفح Chrome حقيقي على ثلاث سياقات منفصلة (جهازان + وضع تجريبي) وبيانات أُنشئت بالنماذج نفسها. اللقطات في مجلد <code>m2-shots</code>. ثلاثة عيوب ظهرت بالعين ولم تظهرها الاختبارات، وكلها أُصلحت وأُعيد تشغيل المسار بعدها:</p>
<ol>
<li><strong>الشارة كانت تعود إلى «محلي» بعد كل تنقل</strong>: رأس الشاشة كان يُبنى من جديد بنص ثابت. صار يرسم الحالة الحقيقية.</li>
<li><strong>إنشاء عميل أو صنف لم يكن يُطلق أي مزامنة</strong>: الحدث <code>pt:saved</code> كان يُطلق من شاشة الفواتير والمدفوعات فقط، والمحرك كان يسمعه على <code>window</code> بمرحلة فقاعية. صار المتجر نفسه يعلن كل كتابة، والمحرك يسمع على <code>document</code>.</li>
<li><strong>سجل وصل من السيرفر لم يظهر في الشاشات</strong>: ذاكرة المتجر المؤقتة لم تكن تُفرَّغ بعد السحب. صار السحب يفرّغها قبل إعادة بناء المشتقات.</li>
</ol>
<p>بعد الإصلاح: العميل «مزرعة البركة» أُنشئ على الموبايل وظهر على اللابتوب، وتعديل أوفلاين ظهرت شارة «٢ تغييرات معلّقة» ثم «متزامن» بعد عودة الشبكة.</p>

<h2>٤) ما لم يُتحقق منه (بصراحة)</h2>
<ul>
<li><strong>لم يُنشر على Cloudflare</strong>: لا يوجد وصول شبكي مصادق من هنا. الملفان يُلصقان يدوياً.</li>
<li><strong>زمن الدخول على تشغيل Cloudflare غير مُقاس</strong>. المقاس هنا على Node فقط: التشفير بـ١٠٠٬٠٠٠ تكرار استغرق نحو ٢٠ مللي ثانية (٢ مللي ثانية لـ١٠٬٠٠٠). حد الخطة المجانية ١٠ مللي ثانية لكل طلب، فاحتمال تجاوزه في الدخول قائم. لذلك: استجابة <code>/setup</code> تُرجع <code>hashMs</code> المقاس على تشغيلك، وإن ظهر <code>Error 1102</code> فالخيارات مكتوبة في README (الخطة المدفوعة ٥ دولار، أو <code>PIN_ITERATIONS=25000</code> قبل الإعداد الأول).</li>
<li><strong>إلغاء جهاز من الواجهة</strong> مُختبر على الـAPI (403 و«device-revoked») وعلى الشاشة، لكن لم أُلغِ جهازاً حقيقياً ثم أعدت الربط على جهازين فيزيائيين.</li>
<li><strong>iOS/Safari</strong> لم يُجرَّب؛ التجربة على Chrome فقط.</li>
<li>الأداء مع عشرات الآلاف من السجلات لم يُقس؛ أكبر حجم مُختبر ٥٠٤ مستند في بيانات M1 التجريبية.</li>
</ul>

<h2>٥) الحدود والقياسات (تحقّقت منها يوم ١٣ ديسمبر ٢٠٢٦ من صفحات Cloudflare الرسمية)</h2>
<table>
<tr><th>الحد</th><th>الخطة المجانية</th><th>تقديرك (٣–٤ أجهزة)</th></tr>
<tr><td>طلبات الـWorker</td><td>١٠٠٬٠٠٠ يومياً</td><td>نحو ٢٬٠٠٠–٣٬٠٠٠ (سحب كل دقيقتين لكل جهاز + دفعات)</td></tr>
<tr><td>زمن CPU للطلب</td><td>١٠ مللي ثانية</td><td>المزامنة أقل بكثير؛ الدخول هو الخطر (انظر ٤)</td></tr>
<tr><td>صفوف تُقرأ من D1</td><td>٥ ملايين يومياً</td><td>آلاف</td></tr>
<tr><td>صفوف تُكتب في D1</td><td>١٠٠٬٠٠٠ يومياً</td><td>٥٠٠ فاتورة ≈ ٥٠٠ صف + فهارس</td></tr>
<tr><td>مساحة التخزين</td><td>٥ جيجا</td><td>سجلات نصية أقل من ٥٠ ميجا سنوياً</td></tr>
</table>
<p>لو وصل حد يومي: الطلبات تُرفض حتى ٠٠:٠٠ UTC، والتطبيق يظهر «خطأ» ويحفظ كل شيء محلياً؛ لا يُفقد سجل، والمزامنة تكمل بعد إعادة الحد.</p>

<h2>٦) النسخ الاحتياطي — كما طلبت</h2>
<p>النسخة اليومية التلقائية بقيت كما هي: على الجهاز، في قاعدة منفصلة، وتنزيل ملف باسم <code>backup-auto-YYYY-MM-DD.json</code>. لا شيء من النسخ يُرفع للسحابة: بيانات المزامنة (الرمز، المؤشر، النسخ الأساسية، الرقم السريع) ليست داخل الملفات ولا تُرسل، وهذا مُختبر.</p>

<h2>٧) خطواتك على Cloudflare (باختصار)</h2>
<ol>
<li>D1 → قاعدة <code>nomo</code> → Console → الصق <code>backend/schema.sql</code> → Execute.</li>
<li>Workers → Create Worker باسم <code>nomo-sync</code> → Edit code → الصق <code>backend/worker.js</code> → Deploy.</li>
<li>Settings → Bindings → D1 → الاسم <code>DB</code> → قاعدة <code>nomo</code>.</li>
<li>Settings → Variables: <code>SETUP_KEY</code> و<code>TOKEN_SECRET</code> كأسرار، و<code>ALLOWED_ORIGIN</code> = <code>https://alisaeed010277-cpu.github.io</code> → Deploy.</li>
<li>افتح <code>https://&lt;رابط الـWorker&gt;/health</code> ثم من التطبيق: ⚙ → المزامنة → العنوان → «ربط هذا الجهاز كأول جهاز».</li>
<li>على الجهاز الثاني: نفس العنوان → «دخول جهاز إضافي» → اسم المستخدم والرقم السري.</li>
</ol>
<p class="small">التفاصيل الكاملة بالخطوات وما ستراه على الشاشة في <code>backend/README-backend.md</code>، وأوامر التحقق في <code>backend/smoke-test.md</code>.</p>

<h2>٨) ملفات التسليم</h2>
<ul>
<li>حزمة البناء الكاملة: <code>nomo-m2.zip</code> (نفس بنية المشروع، بلا node_modules).</li>
<li>التقرير: هذا الملف.</li>
<li>اللقطات: <code>m2-shots/01..20</code> من المتصفح الحقيقي.</li>
</ul>
<p class="small">ملاحظة: رقم إصدار قاعدة البيانات المحلية صار ٤ وليس ٣ كما في الطلب، لأن البناء الحالي كان قد وصل إلى ٣ بالفعل؛ الترقية الجديدة تُضيف مخزن <code>recordSync</code> وتأخذ لقطة قبلها، ومُختبرة.</p>

</body></html>
"""

html_path = Path("/tmp/nomo-report.html")
html_path.write_text(doc, encoding="utf-8")
subprocess.run([
    "google-chrome", "--headless", "--no-sandbox", "--disable-gpu",
    "--no-pdf-header-footer", f"--print-to-pdf={OUT}", f"file://{html_path}",
], capture_output=True, text=True)
print("pdf:", OUT, OUT.exists(), OUT.stat().st_size if OUT.exists() else 0)
print("tests:", counts)
