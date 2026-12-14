FROM node:20-bullseye

WORKDIR /app

# Install system dependencies
RUN apt-get update && \
    apt-get install -y \
    ffmpeg \
    webp \
    git \
    build-essential \
    python3 && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy application code
COPY . .

# Create database directory
RUN mkdir -p database

# Set production environment
ENV NODE_ENV=production

# Expose port (optional, remove if not needed)
EXPOSE 3000

# Start application
CMD ["npm", "start"]

