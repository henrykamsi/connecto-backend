#!/bin/bash
read -p "Render server URL: " URL
URL=${URL%/}
case "$URL" in http*) ;; *) URL="https://$URL" ;; esac
read -p "Admin email: " EM
read -s -p "Admin password: " PW; echo

R=$(curl -s -X POST "$URL/control-api/login" -H "Content-Type: application/json" \
  -d "{\"email\":\"$EM\",\"password\":\"$PW\"}")
TOKEN=$(echo "$R" | grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -z "$TOKEN" ]; then echo "❌ Login failed: $R"; exit 1; fi
echo "✅ Logged in"

read -p "Banned user's email or username: " Q
U=$(curl -s -G "$URL/api/v1/hq/users" --data-urlencode "q=$Q" -H "Authorization: Bearer $TOKEN")
UID_=$(echo "$U" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
UEM=$(echo "$U" | grep -o '"email":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -z "$UID_" ]; then echo "❌ User not found"; exit 1; fi
echo "Found: $UEM (id $UID_)"
read -p "Unban all devices for this user? (yes/no): " OK
[ "$OK" != "yes" ] && { echo "Cancelled. Nothing changed."; exit 0; }

OUT=$(curl -s -w "\nHTTP %{http_code}" -X POST "$URL/api/v1/hq/devices/unban" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"id\":\"$UID_\"}")
echo "$OUT"
if echo "$OUT" | grep -q '"success":true'; then echo "✅ DONE: devices unbanned"; else echo "❌ Failed"; fi
