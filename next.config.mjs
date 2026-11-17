export default {
 serverExternalPackages:['pg'],
 devIndicators:false,
 poweredByHeader:false,
 async rewrites(){return [{source:'/healthy',destination:'/api/healthy'}];},
};
