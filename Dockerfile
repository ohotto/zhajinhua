# syntax=docker/dockerfile:1

# 多人炸金花服务端：纯 Python 标准库实现，无第三方依赖
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8765

WORKDIR /app

# 先拷贝业务代码与静态资源（无 requirements.txt，无需 pip install）
COPY server.py game_engine.py ./
COPY static ./static
COPY bgm ./bgm

# 以非 root 用户运行
RUN useradd --create-home --shell /usr/sbin/nologin appuser
USER appuser

EXPOSE 8765

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD python3 -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"8765\")}/', timeout=3)"

CMD ["python3", "server.py", "--host", "0.0.0.0"]
