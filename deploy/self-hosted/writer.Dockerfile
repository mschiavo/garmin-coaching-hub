FROM python:3.12.10-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY sync_garmin.py import_garmin_history.py garmin_coverage.py ./
COPY deploy/self-hosted/bootstrap.py deploy/self-hosted/bootstrap.py
COPY supabase/ supabase/
