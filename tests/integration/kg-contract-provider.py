"""通过标准输入输出把 FinTrace 的 HTTP 请求交给 News 的本地 ASGI 测试应用。"""

import asyncio
import contextlib
import json
import runpy
import sys
from pathlib import Path


def block_network(event, _args):
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto"}:
        raise RuntimeError("Network access is disabled for the News provider fixture")


async def serve(checkout: Path, fixture_dir: Path) -> None:
    sys.addaudithook(block_network)
    sys.path.insert(0, str(checkout))
    with contextlib.redirect_stdout(sys.stderr):
        import httpx

        helper = runpy.run_path(str(checkout / "tests/unit/test_sync_api.py"))
        app, _, _ = helper["_build_mounted_app"](fixture_dir)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://news-provider.test",
        trust_env=False,
    ) as client:
        for line in sys.stdin:
            request = json.loads(line)
            if request["method"] != "GET" or request["path"].split("?")[0] != "/api/sync/v1/entities/ent_catl/events":
                raise ValueError(f"Unexpected fixture request: {request['method']} {request['path']}")
            with contextlib.redirect_stdout(sys.stderr):
                response = await client.request(request["method"], request["path"], headers=request["headers"])
            print(json.dumps({"status": response.status_code, "body": response.json()}), flush=True)


if __name__ == "__main__":
    asyncio.run(serve(Path(sys.argv[1]), Path.cwd()))
