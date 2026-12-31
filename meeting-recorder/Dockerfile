FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7
WORKDIR /recorder
COPY requirements.txt ./
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY media.py worker.py ./
ENV PYTHONDONTWRITEBYTECODE=1 HF_HUB_OFFLINE=1
USER 65532:65532
CMD ["python", "-u", "worker.py"]
