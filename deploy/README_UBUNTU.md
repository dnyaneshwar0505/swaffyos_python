# Ubuntu Server Deployment Guide (Nginx + Gunicorn + PostgreSQL)

## 1. Install OS Packages
```bash
sudo apt update
sudo apt install -y python3.11 python3.11-venv python3-pip nginx postgresql postgresql-contrib
```

## 2. Provision PostgreSQL Database & Role
```bash
sudo -u postgres psql -c "CREATE USER swaffyos WITH PASSWORD 'REPLACE_WITH_STRONG_PASSWORD';"
sudo -u postgres psql -c "CREATE DATABASE swaffyos OWNER swaffyos;"
```

## 3. Install Application & Virtualenv
```bash
sudo useradd --system --create-home --shell /bin/bash swaffyos
sudo mkdir -p /opt/swaffyos /var/lib/swaffyos/quotation-pdfs /etc/swaffyos
sudo chown -R swaffyos:www-data /var/lib/swaffyos

# Copy swaffyos_py to /opt/swaffyos/swaffyos_py, then:
cd /opt/swaffyos/swaffyos_py
python3.11 -m venv .venv
.venv/bin/pip install -r requirements-prod.txt
```

## 4. Configure `/etc/swaffyos/swaffyos.env`
```env
DJANGO_SETTINGS_MODULE=config.settings.prod
DJANGO_SECRET_KEY=replace-with-64-random-characters
DJANGO_ALLOWED_HOSTS=solar.example.com
APP_BASE_URL=https://solar.example.com
DJANGO_CSRF_TRUSTED_ORIGINS=https://solar.example.com
DATABASE_URL=postgresql://swaffyos:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:5432/swaffyos
PUBLIC_IP_HASH_SECRET=replace-with-at-least-32-random-characters
SWAFFY_PDF_STORAGE_DIR=/var/lib/swaffyos/quotation-pdfs
```

## 5. Migrate & Collect Static Assets
```bash
set -a && source /etc/swaffyos/swaffyos.env && set +a
.venv/bin/python manage.py migrate
.venv/bin/python manage.py collectstatic --noinput
```

## 6. Enable Gunicorn + Nginx + HTTPS
```bash
sudo cp deploy/swaffyos.service /etc/systemd/system/swaffyos.service
sudo systemctl daemon-reload
sudo systemctl enable --now swaffyos

sudo cp deploy/nginx-swaffyos.conf /etc/nginx/sites-available/swaffyos
sudo ln -s /etc/nginx/sites-available/swaffyos /etc/nginx/sites-enabled/swaffyos
sudo nginx -t && sudo systemctl reload nginx
# Optional TLS with Let's Encrypt:
# sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d solar.example.com
```
