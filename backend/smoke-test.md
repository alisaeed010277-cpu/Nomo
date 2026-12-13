# smoke-test.md — أوامر curl على النشر الحقيقي

شغّلها من أي طرفية (كمبيوتر أو Termux على الموبايل). بدّل القيمتين:

```bash
BASE=https://nomo-sync.NAME.workers.dev      # رابط الـWorker
SETUP_KEY='المفتاح-الذي-وضعته-في-SETUP_KEY'
```

## ١) الصحة

```bash
curl -s "$BASE/health"
```

المتوقع: `{"ok":true,"service":"nomo-sync","version":"2.0.0","serverTime":"..."}`

## ٢) الإعداد (مرة واحدة فقط، وقبل ربط أي جهاز من التطبيق)

```bash
curl -s -X POST "$BASE/setup" \
  -H 'content-type: application/json' \
  -d "{\"setupKey\":\"$SETUP_KEY\",\"username\":\"ali\",\"displayName\":\"علي\",\"pin\":\"123456\",\"deviceId\":\"smoke-device-1\",\"deviceLabel\":\"smoke\"}"
```

المتوقع: `{"ok":true,"workspaceId":"ws_...","device":{"code":"A"},"token":"...","hashIterations":100000,"hashMs":...}`

لو ظهر `{"error":"already-set-up"}` فهذا صحيح: المستخدم موجود بالفعل.
**لا تنفّذ هذه الخطوة إن كنت ستُسجّل من التطبيق أولاً** — أول /setup هو الذي ينشئ المالك.

## ٣) الدخول

```bash
curl -s -X POST "$BASE/auth/login" \
  -H 'content-type: application/json' \
  -d '{"username":"ali","pin":"123456","deviceId":"smoke-device-2","deviceLabel":"smoke2"}'
```

المتوقع: `{"ok":true,...,"device":{"code":"B"},"token":"...","expiresAt":"..."}`
خطأ مقصود (رقم سري غلط): `{"error":"login-failed"}` بحالة 401، والنص لا يفرّق بين مستخدم موجود وغير موجود.

احفظ الرمز:

```bash
TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d '{"username":"ali","pin":"123456","deviceId":"smoke-device-2","deviceLabel":"smoke2"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
WORKSPACE=$(curl -s "$BASE/me" -H "authorization: Bearer $TOKEN" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["workspaceId"])')
```

## ٤) /me

```bash
curl -s "$BASE/me" -H "authorization: Bearer $TOKEN"
```

## ٥) push

```bash
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
curl -s -X POST "$BASE/sync/push" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "{
  \"batchId\":\"smoke-batch-1\",
  \"workspaceId\":\"$WORKSPACE\",
  \"changes\":[{\"store\":\"parties\",\"id\":\"smoke-party-1\",\"baseSeq\":0,\"deleted\":false,\"body\":{
    \"id\":\"smoke-party-1\",\"division\":\"feed\",\"name\":\"طرف تجربة\",\"nameNormalized\":\"طرف تجربه\",
    \"phone\":\"0100\",\"address\":\"\",\"notes\":\"\",\"creditLimit\":null,\"isCustomer\":true,\"isSupplier\":false,
    \"linkGroupId\":null,\"createdAt\":\"$NOW\",\"updatedAt\":\"$NOW\",\"createdBy\":\"smoke\",\"updatedBy\":\"smoke\",
    \"deviceId\":\"smoke-device-2\",\"deletedAt\":null,\"rev\":1}}]
}"
```

المتوقع: `{"results":[{"store":"parties","id":"smoke-party-1","status":"applied","seq":N,...}]}`
أعد نفس الأمر بنفس `batchId`: المتوقع `"replay":true` ونتيجة مطابقة، بدون أي كتابة جديدة.

## ٦) pull

```bash
curl -s -X POST "$BASE/sync/pull" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"workspaceId\":\"$WORKSPACE\",\"since\":0,\"limit\":50}"
```

المتوقع: `{"changes":[...],"nextSeq":N,"hasMore":false,...}` — وبداخلها `smoke-party-1`.
استخدم `nextSeq` في `since` لطلب الصفحة التالية.

## ٧) الإدارة (المالك فقط)

```bash
curl -s "$BASE/admin/devices" -H "authorization: Bearer $TOKEN"
curl -s "$BASE/admin/conflicts" -H "authorization: Bearer $TOKEN"
curl -s "$BASE/admin/export" -H "authorization: Bearer $TOKEN" -o nomo-server-export.json
```

## ٨) الرفض المتوقع (تأكد أن الحماية شغالة)

```bash
# بلا رمز
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/sync/pull" -H 'content-type: application/json' -d '{}'
# → 401

# أصل غير مسموح
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/health" -H 'origin: https://evil.example'
# → 403

# رمز معدَّل
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/me" -H "authorization: Bearer ${TOKEN}x"
# → 401
```

## ٩) ماذا بعد

- شارة التطبيق يجب أن تقول **متزامن** على الجهازين.
- أنشئ فاتورة على الموبايل، ثم افتح اللابتوب: تظهر خلال دقيقتين (أو فوراً بزر «مزامنة الآن»).
- لو ظهر خطأ في أي خطوة أعلاه، لا تمسح بيانات أي جهاز: أرسل نص الخطأ ورقمه.
