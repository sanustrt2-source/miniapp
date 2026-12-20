# Образ для хостингов с Docker (Render, Timeweb Cloud, VPS и т.п.).
# Секреты в образ НЕ копируются: передайте их через переменные окружения хостинга
# (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BOT_TOKEN, при необходимости PORT).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8080

WORKDIR /app

COPY server.py ./
COPY index.html game.js ./
COPY vendor ./vendor

EXPOSE 8080

CMD ["python", "server.py"]
