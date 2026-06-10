import sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from playwright.sync_api import sync_playwright

out = sys.argv[1] if len(sys.argv) > 1 else "shot.png"
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 860, "height": 1200})
    logs = []
    page.on("console", lambda m: logs.append(f"[{m.type}] {m.text[:300]}"))
    page.on("pageerror", lambda e: logs.append(f"[pageerror] {str(e)[:400]}"))
    page.goto("http://localhost:5173", timeout=60000)
    page.wait_for_selector("text=WASTE ATLAS", timeout=90000)
    page.wait_for_timeout(15000)  # let wasm connect + queries run
    page.screenshot(path=out, full_page=True)
    print("BODY_TEXT_START")
    print(page.inner_text("body")[:1500])
    print("BODY_TEXT_END")
    for l in logs[-30:]:
        print(l)
    browser.close()
