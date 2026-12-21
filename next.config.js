/** @type {import('next').NextConfig} */

const nextConfig = {
  // Generic Next.js configuration for Node runtime deployments.
  trailingSlash: false,

  webpack: (config, { dev }) => {
    if (!dev) {
      config.cache = false;
      
      if (config.plugins) {
        config.plugins = config.plugins.filter(
          plugin => plugin.constructor.name !== 'BundleAnalyzerPlugin'
        );
      }
    }
    
    return config;
  },
  
  // Next 15: instrumentation.ts is picked up without a flag, and
  // outputFileTracingRoot is a top-level option.
  outputFileTracingRoot: process.cwd(),

  experimental: {
    optimizePackageImports: ['lucide-react', '@radix-ui/react-dialog'],
  },
  
  compress: true,
  
  productionBrowserSourceMaps: false,
  
  // Keep standalone output for container-style Node deployments.
  output: 'standalone',
};

module.exports = nextConfig;
