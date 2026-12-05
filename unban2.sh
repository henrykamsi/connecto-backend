T="kamsih924@gmail.com"
read -p "Render URL: " URL; URL=${URL%/}
case "$URL" in http*) ;; *) URL="https://$URL";; esac
read -p "Admin email: " EM
read -s -p "Admin password: " PW; echo
TOKEN=$(curl -s -X POST "$URL/control-api/login" -H "Content-Type: application/json" \
  -d "{\"email\":\"$EM\",\"password\":\"$PW\"}" | grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4)
[ -z "$TOKEN" ] && { echo "❌ Login failed"; exit 1; }
echo "✅ Logged in"
U=$(curl -s -G "$URL/api/v1/hq/users" --data-urlencode "q=$T" -H "Authorization: Bearer $TOKEN")
echo "$U" | grep -qi "\"email\":\"$T\"" || { echo "❌ $T not found"; exit 1; }
ID=$(echo "$U" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
OUT=$(curl -s -w "\nHTTP %{http_code}" -X POST "$URL/api/v1/hq/devices/unban" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "{\"id\":\"$ID\"}")
echo "$OUT"
echo "$OUT" | grep -q '"success":true' && echo "✅ DONE: devices unbanned for $T" || echo "❌ Failed"
