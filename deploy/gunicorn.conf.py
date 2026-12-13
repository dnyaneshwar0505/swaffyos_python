"""Gunicorn production configuration for Ubuntu Server."""
import multiprocessing

bind = "unix:/run/swaffyos/gunicorn.sock"
workers = max(2, multiprocessing.cpu_count() * 2 + 1)
worker_class = "gthread"
threads = 2
timeout = 60
graceful_timeout = 30
keepalive = 5
max_requests = 1000
max_requests_jitter = 100
accesslog = "-"
errorlog = "-"
loglevel = "info"
