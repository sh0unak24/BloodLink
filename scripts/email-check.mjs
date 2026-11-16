import {getEmailConfig} from '../lib/resend-email.mjs';

try{
 const config=getEmailConfig();
 console.log('Donor-request email mode:',config.mode);
 if(config.mode==='off')console.log('Email is disabled. In-app donor alerts continue normally.');
 else{
  console.log('Sending key: configured (hidden)');
  console.log('Sender:',config.from);
  console.log('Hosted template:',config.templateId);
  console.log('Dashboard link:',config.dashboardUrl);
  if(config.localTest)console.log(`Restricted local email test: ${config.localTestRecipients.length} approved inboxes. Subjects are marked as tests; links open the local app.`);
  if(config.mode==='test')console.log('All alerts go to the simulated recipient:',config.testTo);
  console.log('Configuration is valid. This check does not send an email or verify provider delivery.');
 }
}catch{
 console.error('Email configuration is incomplete or invalid. Check the Resend settings in .env.local against .env.example.');
 process.exitCode=1;
}
