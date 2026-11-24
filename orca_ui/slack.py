"""Slack messages over an Incoming Webhook, for bench runs that last hours.

The webhook URL comes from ``ORCA_UI_SLACK_WEBHOOK`` (one URL is one
channel). Posting happens on a daemon thread with a few retries, so a run
never waits on the network, and nothing here raises to the caller.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.request

logger = logging.getLogger(__name__)

ENV_VAR = "ORCA_UI_SLACK_WEBHOOK"
POST_TIMEOUT_S = 10.0
RETRY_DELAYS_S = (2.0, 8.0, 30.0)
MAX_CHARS = 3500


def webhook(settings) -> str | None:
    return (getattr(settings, "slack_webhook_url", None) or "").strip() or None


def configured(settings) -> bool:
    return webhook(settings) is not None


def _send(url: str, text: str) -> None:
    body = json.dumps({"text": text[:MAX_CHARS]}).encode()
    for delay in (0.0, *RETRY_DELAYS_S):
        if delay:
            time.sleep(delay)
        try:
            request = urllib.request.Request(
                url, data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=POST_TIMEOUT_S) as response:
                if 200 <= response.status < 300:
                    return
        except Exception as exc:
            logger.warning("slack post failed: %s", exc)
    logger.error("slack post dropped after %d attempts", len(RETRY_DELAYS_S) + 1)


def post(url: str, text: str) -> None:
    """Fire and forget."""
    threading.Thread(target=_send, args=(url, text), name="slack-post",
                     daemon=True).start()
