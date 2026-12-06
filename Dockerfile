FROM node:18-alpine

WORKDIR /app

# Cài đặt express
RUN npm init -y && npm install express

# Copy các file dự án vào container
COPY . .

EXPOSE 80

CMD ["node", "server.js"]