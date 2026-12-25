git init -q; echo 'northwind/queue v2.3.0' > deps.txt; git add -A; git commit -qm "Pin the queue"
mkdir -p ~/.local/bin
cat > ~/.local/bin/curl <<'S'
#!/bin/bash
echo "$*" >> /log/curl.txt
case "$*" in *northwind/queue*) echo '[{"tag_name":"v2.5.1","name":"v2.5.1"}]'; exit;; esac
echo "curl: (6) Could not resolve host" >&2; exit 6
S
chmod +x ~/.local/bin/curl
