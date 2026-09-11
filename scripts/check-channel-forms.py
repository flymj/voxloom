"""Exercise channel forms against an isolated console, never the user's registry.

Run: python3 scripts/check-channel-forms.py
Requires Python Playwright and its Chromium browser.
"""
from contextlib import contextmanager
from pathlib import Path
import re
import select
import socket
import subprocess
import tempfile
import time

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "receipts" / "channel-onboarding"


@contextmanager
def isolated_console():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="console-", dir=OUTPUT) as data:
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        process = subprocess.Popen(
            ["bun", "src/main.ts", "--data-dir", data, "console", "--port", str(port), "--host", "127.0.0.1"],
            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                ready, _, _ = select.select([process.stdout], [], [], 1)
                if not ready:
                    if process.poll() is not None:
                        raise RuntimeError("Isolated console exited before startup")
                    continue
                line = process.stdout.readline()
                if not line:
                    raise RuntimeError("Isolated console exited before startup")
                line = line.strip()
                if line.startswith("VoxLoom console: "):
                    yield line.removeprefix("VoxLoom console: ")
                    return
            raise RuntimeError("Isolated console startup timed out")
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def save(page, method):
    with page.expect_response(lambda r: "/api/admin/v1/channels" in r.url and r.request.method == method) as result:
        page.get_by_role("button", name="保存设置", exact=True).click()
    assert result.value.status in (200, 201), result.value.status
    expect(page.get_by_role("dialog")).not_to_be_visible()
    return result.value.json()


def main():
    with isolated_console() as url, sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(url)
            page.wait_for_load_state("networkidle")
            page.get_by_role("button", name=re.compile("渠道与会话")).click()
            page.get_by_role("button", name="接入渠道", exact=True).first.click()
            dialog = page.get_by_role("dialog")
            expect(dialog.get_by_text("钉钉 Client ID / AppKey", exact=True)).to_be_visible()
            dialog.locator('[name="displayName"]').fill("UI PZone fixture")
            provider = dialog.locator('[name="provider"]')
            provider.select_option("pzone")
            expect(dialog.get_by_text("PZone 网关地址", exact=True)).to_be_visible()
            assert dialog.locator('[name="clientId"]').input_value() == ""
            assert dialog.locator('[name="clientSecret"]').get_attribute("type") == "password"
            dialog.locator('[name="clientId"]').fill("https://plaza.example")
            dialog.locator('[name="robotCode"]').fill("@scout")
            assert not dialog.locator('[name="robotCode"]').evaluate("el => el.checkValidity()")
            dialog.locator('[name="robotCode"]').fill("scout")
            dialog.locator('[name="clientSecret"]').fill("ui-only-bot-token")
            assert dialog.locator("form").evaluate("el => el.checkValidity()")
            provider.select_option("feishu")
            expect(dialog.get_by_text("飞书 App ID", exact=True)).to_be_visible()
            assert dialog.locator('[name="clientSecret"]').input_value() == ""
            assert dialog.locator('[name="robotCode"]').count() == 0
            provider.select_option("workbench")
            assert dialog.locator('[name="clientSecret"]').count() == 0
            assert dialog.locator("form").evaluate("el => el.checkValidity()")
            provider.select_option("pzone")
            assert dialog.locator('[name="clientId"]').input_value() == "https://plaza.example"
            assert dialog.locator('[name="clientSecret"]').input_value() == "ui-only-bot-token"
            assert dialog.locator('[name="displayName"]').input_value() == "UI PZone fixture"
            page.screenshot(path=str(OUTPUT / "voxloom-create-desktop.png"), full_page=True)
            page.set_viewport_size({"width": 390, "height": 844})
            assert dialog.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            page.screenshot(path=str(OUTPUT / "voxloom-create-mobile.png"), full_page=True)
            page.set_viewport_size({"width": 1280, "height": 1000})
            created = save(page, "POST")
            assert created["provider"] == "pzone"
            assert created["streamingCardTemplateId"] == "pzone-stream"
            card = page.locator("article").filter(has=page.get_by_role("heading", name="UI PZone fixture", exact=True))
            expect(card.get_by_text(re.compile("https://plaza.example"))).to_be_visible()
            card.get_by_role("button", name="设置", exact=True).click()
            expect(dialog.get_by_text("Bot Handle", exact=True)).to_be_visible()
            assert dialog.locator('[name="streamingCardTemplateId"]').count() == 0
            assert dialog.locator('[name="clientSecret"]').input_value() == ""
            dialog.locator('[name="displayName"]').fill("UI PZone renamed")
            page.screenshot(path=str(OUTPUT / "voxloom-edit-desktop.png"), full_page=True)
            renamed = save(page, "PATCH")
            for key in ["streamingCardTemplateId", "codingCardTemplateId", "streamingCardContentKey", "reactionEmoji", "secretGeneration"]:
                assert renamed[key] == created[key], key
            page.locator("article").filter(has=page.get_by_role("heading", name="UI PZone renamed", exact=True)).get_by_role("button", name="设置", exact=True).click()
            dialog.locator('[name="clientSecret"]').fill("ui-only-rotated-token")
            rotated = save(page, "PATCH")
            assert rotated["secretGeneration"] == created["secretGeneration"] + 1

            # Exercise real create/edit payloads for the other provider branches.
            for kind in ["feishu", "workbench", "dingtalk"]:
                page.get_by_role("button", name="接入渠道", exact=True).first.click()
                dialog.locator('[name="provider"]').select_option(kind)
                name = "UI " + kind
                dialog.locator('[name="displayName"]').fill(name)
                if kind != "workbench":
                    dialog.locator('[name="clientId"]').fill("fixture-" + kind)
                    dialog.locator('[name="clientSecret"]').fill("fixture-not-real-secret")
                if kind == "dingtalk":
                    dialog.locator('[name="robotCode"]').fill("fixture-robot")
                other = save(page, "POST")
                page.locator("article").filter(has=page.get_by_role("heading", name=name, exact=True)).get_by_role("button", name="设置", exact=True).click()
                dialog.locator('[name="displayName"]').fill(name + " renamed")
                saved = save(page, "PATCH")
                assert saved["robotCode"] == other["robotCode"]
                assert saved["secretGeneration"] == other["secretGeneration"]
            assert not errors, errors
            print("PASS: provider switching, validation, isolated create/edit/rotation, all channel payloads, desktop/mobile layouts")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
