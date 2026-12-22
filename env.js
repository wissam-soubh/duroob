// يُحمَّل أولاً: يقرأ ملف .env إن وُجد (للتشغيل المحلي)
try { process.loadEnvFile(); } catch { /* لا يوجد ملف .env */ }
