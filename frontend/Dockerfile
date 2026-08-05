FROM node:20-alpine

WORKDIR /app

# Copy dependency definitions
COPY package*.json ./

# Install dependencies (including devDependencies for Next.js TypeScript build)
RUN npm install

# Copy application files
COPY . .

# Expose Next.js default development port
EXPOSE 3000

# Run in development mode
CMD ["npm", "run", "dev"]
