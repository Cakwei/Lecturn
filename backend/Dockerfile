FROM python:3.12-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt requirements-stt.txt ./
RUN pip install --no-cache-dir -r requirements.txt -r requirements-stt.txt

COPY app ./app

ENV LECTURE_TRANSCRIBE_HOST=0.0.0.0
ENV LECTURE_TRANSCRIBE_PORT=8765
EXPOSE 8765

VOLUME ["/app/data"]

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8765"]
