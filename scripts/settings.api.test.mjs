import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {client,success,cleanup} from './test-client.mjs';

test('settings persist to the account; email and password changes require reauthentication',async()=>{
 const run=randomUUID(),suffix=String(Date.now()).slice(-8),city='Settings-test-'+run;
 const email=`settings-${run}@example.test`,newEmail=`changed-${run}@example.test`,otherEmail=`settings-other-${run}@example.test`;
 const password='Fictional settings passphrase 42!',newPassword='new12!';
 const account=client(),other=client(),visitor=client(),secondSession=client();
 const fixture={name:'आरव पाटील',email,password,phone:'94'+suffix,blood:'B+',city,locality:'Central',consent:true};
 const update={name:'आरव नाईक',email,phone:'96'+suffix,blood:'O-',city,locality:'West',available:false};
 try{
  success(await account.call('auth/signup',fixture),'settings account signup');
  success(await other.call('auth/signup',{...fixture,name:'Fictional independent donor',email:otherEmail,phone:'95'+suffix}),'independent account signup');
  const ownBefore=success(await account.call('donor/me'),'initial settings profile');
  const otherBefore=success(await other.call('donor/me'),'independent profile');
  assert.equal((await visitor.call('donor/settings',update)).status,401,'anonymous settings changes are forbidden');
  success(await account.call('donor/settings',{...update,id:otherBefore.profile.id,accountId:otherBefore.account.id}),'save own settings with injected foreign identifiers');
  const saved=success(await account.call('donor/me'),'saved settings');
  assert.equal(saved.profile.id,ownBefore.profile.id,'settings target the authenticated profile');
  for(const key of ['name','phone','blood','city','locality','available'])assert.equal(saved.profile[key],update[key],key+' should persist');
  assert.equal(saved.account.name,update.name,'account name stays synchronized');
  const untouched=success(await other.call('donor/me'),'independent account is unchanged');
  assert.equal(untouched.profile.name,otherBefore.profile.name);
  assert.equal(untouched.profile.phone,otherBefore.profile.phone);

  const invalidSettings=[
   {...update,email:'missing-at.example.test'},
   {...update,email:'two@@example.test'},
   {...update,email:'person@-invalid.example'},
   {...update,phone:'123456789'},
   {...update,phone:'12345678901'},
   {...update,phone:'+919876543210'},
   {...update,phone:'12345abcde'},
   {...update,city:'   '},
   {...update,blood:'X+'},
  ];
  for(const body of invalidSettings)assert.equal((await account.call('donor/settings',body)).status,400,'malformed settings must be rejected');
  assert.equal(success(await account.call('donor/me'),'profile after invalid writes').profile.phone,update.phone,'invalid writes cannot mutate profile');

  const noReauth=await account.call('donor/settings',{...update,email:newEmail});
  assert.equal(noReauth.status,400,'changing email requires current password');
  const wrongReauth=await account.call('donor/settings',{...update,email:newEmail,currentPassword:'Incorrect current password'});
  assert.equal(wrongReauth.status,400,'wrong current password cannot change email');
  const duplicate=await account.call('donor/settings',{...update,name:'Must not persist',phone:'97'+suffix,email:otherEmail,currentPassword:password});
  assert.equal(duplicate.status,409,'another account email cannot be claimed');
  const rolledBack=success(await account.call('donor/me'),'profile after duplicate email');
  assert.equal(rolledBack.account.email,email);
  assert.equal(rolledBack.profile.name,update.name,'duplicate email rejects entire settings transaction');
  assert.equal(rolledBack.profile.phone,update.phone,'duplicate email does not partially persist phone');

  success(await account.call('donor/settings',{...update,email:newEmail,currentPassword:password}),'reauthenticated email change');
  const changed=success(await account.call('donor/me'),'changed email account');
  assert.equal(changed.account.email,newEmail);
  const freshLogin=client();
  success(await freshLogin.call('auth/signin',{email:newEmail,password}),'signin with updated email');
  assert.equal(success(await freshLogin.call('donor/me'),'profile after new email login').profile.id,ownBefore.profile.id);
  const oldEmailLogin=client();
  assert.equal((await oldEmailLogin.call('auth/signin',{email,password})).status,401,'old email is no longer a login');

  assert.equal((await visitor.call('auth/password',{currentPassword:password,newPassword})).status,401,'password changes require authentication');
  const missing=await account.call('auth/password',{newPassword});
  assert.equal(missing.status,400,'current password is mandatory');
  const wrong=await account.call('auth/password',{currentPassword:'Wrong password',newPassword});
  assert.equal(wrong.status,400,'wrong password cannot change credentials');
  for(const invalidPassword of ['new1!', 'abcdef', '123456', 'abc12 ']){
   const invalid=await account.call('auth/password',{currentPassword:password,newPassword:invalidPassword});
   assert.equal(invalid.status,400,'new password must satisfy the length and special-character policy');
   assert.ok(invalid.data.fields.newPassword,'password update identifies the invalid field');
  }
  success(await secondSession.call('auth/signin',{email:newEmail,password}),'another live account session');
  const replayOldCurrent=client(account.cookies()),replayOther=client(secondSession.cookies());
  success(await account.call('auth/password',{currentPassword:password,newPassword}),'password change');
  assert.equal((await account.call('donor/me')).status,200,'password change issues a fresh current session');
  assert.equal((await replayOldCurrent.call('donor/me')).status,401,'previous current session token is revoked');
  assert.equal((await replayOther.call('donor/me')).status,401,'other browser session is revoked');
  assert.equal((await freshLogin.call('donor/me')).status,401,'all older account sessions are revoked');
  const oldPassword=client(),newPasswordLogin=client();
  assert.equal((await oldPassword.call('auth/signin',{email:newEmail,password})).status,401,'old password stops working');
  success(await newPasswordLogin.call('auth/signin',{email:newEmail,password:newPassword}),'signin with new password');
  assert.equal(success(await newPasswordLogin.call('donor/me'),'profile after password rotation').profile.id,ownBefore.profile.id);
  assert.equal((await other.call('donor/me')).status,200,'different account sessions remain valid');
 }finally{
  try{await cleanup(await db(),{emails:[email,newEmail,otherEmail],hospitals:[],city});}finally{await disconnect();}
 }
});
