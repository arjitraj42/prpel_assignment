FROM node:20-alpine

WORKDIR /app

# Copy dependency files
COPY package*.json ./

# Install dependencies (including devDependencies for TypeScript and hot-reloading)
RUN npm install

# Copy remaining backend application code
COPY . .

# Build TypeScript code
RUN npm run build

# Expose port
EXPOSE 4000

# Command to seed database and start backend in development mode
CMD ["sh", "-c", "npm run db:setup && npm run dev"]
