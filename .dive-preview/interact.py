import sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 860, "height": 1200})
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)[:300]))
    page.goto("http://localhost:5173", timeout=60000)
    page.wait_for_selector("text=WASTE ATLAS", timeout=90000)
    page.wait_for_timeout(12000)

    # hazardous filter
    page.click("text=hazardous", strict=False)
    page.wait_for_timeout(6000)
    page.screenshot(path="shot_haz.png", clip={"x": 0, "y": 230, "width": 860, "height": 560})

    # year 2012 via slider
    page.eval_on_selector("input[type=range]", """(el) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '2012');
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
    }""")
    page.wait_for_timeout(1500)
    page.screenshot(path="shot_2012.png", clip={"x": 0, "y": 230, "width": 860, "height": 560})

    # industry filter Energy
    page.select_option("select", "Energy")
    page.wait_for_timeout(6000)
    page.screenshot(path="shot_energy.png", clip={"x": 0, "y": 230, "width": 860, "height": 560})

    # switch matchmaker flow to Food & beverage -> Energy (3rd button)
    page.select_option("select", "All")
    page.click("text=Food & beverage  Energy", strict=False)
    page.wait_for_timeout(5000)
    page.screenshot(path="shot_flow.png", full_page=True)

    print("URL:", page.url)
    print("ERRORS:", errs if errs else "none")
    browser.close()
