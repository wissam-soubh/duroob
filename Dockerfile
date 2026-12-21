# اختياري: لمن يفضّل النشر بحاوية (Fly.io وغيرها). على Render المجاني يكفي render.yaml بدون Docker.
FROM node:22-alpine
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --omit=optional

COPY . .

ENV NODE_ENV=production \
    PORT=3000
# DATABASE_URL يُمرَّر كمتغير بيئة عند التشغيل (رابط Neon)
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/api/health || exit 1
CMD ["npm", "start"]
