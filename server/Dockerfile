FROM python:3.12-slim
WORKDIR /app
COPY server.py .
ENV SHELF_DIR=/shelf PORT=8080
EXPOSE 8080
CMD ["python", "server.py"]