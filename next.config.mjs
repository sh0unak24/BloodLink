export default {
 output:'standalone',
 serverExternalPackages:['pg'],
 devIndicators:false,
 poweredByHeader:false,
 generateBuildId(){return process.env.GITHUB_SHA||null;},
 async rewrites(){return [{source:'/health',destination:'/api/health'},{source:'/healthy',destination:'/api/healthy'}];},
};
