FROM node:20-alpine

WORKDIR /app

# 1. Dependencies first (cached layer).
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 2. Application code.
COPY server.js ./
COPY public ./public
COPY seed-data ./seed-data
RUN node --check server.js
RUN node -e "const fs=require('fs'),vm=require('vm');for(const f of ['public/index.html','public/admin.html']){const h=fs.readFileSync(f,'utf8');const scripts=[...h.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];if(!scripts.length)throw Error('No scripts found: '+f);scripts.forEach((s,i)=>new vm.Script(s[1],{filename:f+':script-'+(i+1)}));console.log('PASS: '+f+' ('+scripts.length+' scripts)');}"

# 3. Fail the BUILD ??? not the running site ??? if the UI is missing or empty.
#    A deploy that cannot serve the page should never go live.
RUN test -s public/index.html \
    || (echo "=========================================================="; \
        echo " BUILD FAILED: public/index.html is missing or empty."; \
        echo " The web page lives in public/index.html."; \
        echo " Commit that file (not just server.js) and redeploy."; \
        echo "=========================================================="; exit 1)

RUN echo "UI size: $(wc -c < public/index.html) bytes"

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.js"]

