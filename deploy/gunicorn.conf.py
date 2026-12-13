"""Gunicorn production config for Flask-SocketIO + GeventWebSocketWorker on Ubuntu."""

bind = "unix:/run/swaffyos/gunicorn.sock"
worker_class = "geventwebsocket.gunicorn.workers.GeventWebSocketWorker"
# Single Gevent worker handles 1,000+ concurrent HTTP/WebSocket greenlets while
# keeping in-memory Flask-SocketIO rooms consistent without requiring Redis.
workers = 1
worker_connections = 1000
timeout = 60
graceful_timeout = 30
keepalive = 5
accesslog = "-"
errorlog = "-"
loglevel = "info"
