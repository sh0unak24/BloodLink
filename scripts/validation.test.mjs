import {test} from 'node:test';
import assert from 'node:assert/strict';
import {emailError,phoneError,passwordError,validateDonor,validateRequest,validateProfile,requesterTypes} from '../lib/validation.mjs';
import {hashPassword,checkPassword} from '../lib/auth.mjs';
const profile={name:'आरव पाटील',email:'donor+local@example.test',phone:'9876543210',blood:'O-',city:'पुणे',locality:'कोथरूड',available:true};

test('email syntax rejects ambiguous addresses and malformed domains',()=>{
 for(const email of ['person.example.test','one@@example.test','one@two@example.test','person@-invalid.example','person@invalid-.example','person@example','person@example..test','person@example.test/path','person name@example.test','a..b@example.test','@example.test','person@', 'a'.repeat(65)+'@example.test', 'a@'+('b'.repeat(64))+'.test', 'a'.repeat(255)])assert.ok(emailError(email),`must reject ${email}`);
 for(const email of ['donor@example.test','donor+local@example.test','Aarav.Patil@blood-link.example'])assert.equal(emailError(email),'',`accept conventional address ${email}`);
});
test('phone validation requires exactly ten ASCII digits',()=>{
 assert.equal(phoneError('9876543210'),'');
 for(const phone of ['','123456789','12345678901','+919876543210','12345abcde','98765 43210',' 9876543210','9876543210 ','९८७६५४३२१०',9876543210,null])assert.ok(phoneError(phone),`reject ${String(phone)}`);
});
test('Unicode names and locations are valid, while blank or invalid profile fields are rejected',()=>{
 assert.deepEqual(validateProfile(profile),{});
 assert.deepEqual(validateProfile({...profile,name:"Máire O'Connor-López",city:'São Paulo',locality:'Vila Madalena'}),{});
 for(const [field,value] of [['name','  '],['name','A'],['name','A'.repeat(101)],['name','Name\u0000Injected'],['city','  '],['locality','\n'],['blood','X+'],['phone','123'],['email','person@@example.test']]){
  const errors=validateProfile({...profile,[field]:value});assert.ok(errors[field],`${field} should reject malformed content`);
 }
});
test('signup and blood requests use the same strict phone and profile validation',()=>{
 const signup={...profile,password:'A long fictional passphrase 42!',consent:true};
 assert.deepEqual(validateDonor(signup),{});
 assert.ok(validateDonor({...signup,phone:'+919876543210'}).phone);
 assert.ok(validateDonor({...signup,email:'missing-at.example.test'}).email);
 assert.ok(validateDonor({...signup,password:'short'}).password);
 const request={latitude:-60,longitude:-140,requester_type:'individual',units_required:2,hospital:'Fictional Community Hospital',phone:'9876543210',blood:'A+',city:'पुणे',locality:'कोथरूड'};
 assert.deepEqual(validateRequest(request),{});
 assert.ok(validateRequest({...request,phone:'12345678901'}).phone);
 assert.ok(validateRequest({...request,hospital:'   '}).hospital);
 assert.ok(validateRequest({...request,city:' '}).city);
 assert.ok(validateRequest({...request,blood:'Z+'}).blood);
});
test('new passwords require 6–128 characters and punctuation or a symbol',()=>{
 for(const password of ['', 'abc!2', 'abcdef', '123456', 'Password123456', 'abc12 ', 'abc12\n', 'abc12!\u0000', '!'.repeat(129), null, 123456])assert.ok(passwordError(password),`reject ${JSON.stringify(password)}`);
 for(const password of ['abc12!', '12345#', '!'.repeat(6), 'a'.repeat(127)+'@', 'hello€', 'pass_word', 'word 1!'])assert.equal(passwordError(password),'',`accept ${JSON.stringify(password)}`);
 assert.equal(validateDonor({...profile,password:'abc12!',consent:true}).password,undefined);
 assert.ok(validateDonor({...profile,password:'abcdef',consent:true}).password);
});
test('existing passwords can still be verified without applying the new signup policy',async()=>{
 const existing='LegacyPassphrase42';
 assert.ok(passwordError(existing),'the existing password does not meet the new creation policy');
 const stored=await hashPassword(existing);
 assert.equal(await checkPassword(existing,stored),true);
 assert.equal(await checkPassword('incorrect',stored),false);
});


test('blood requests require a supported requester type and positive whole units',()=>{
 const request={latitude:-60,longitude:-140,requester_type:'individual',units_required:2,hospital:'Fictional Community Hospital',phone:'9876543210',blood:'B+',city:'Fixture City',locality:'Central'};
 assert.deepEqual(requesterTypes,{individual:'Individual',hospital:'Hospital',blood_bank:'Blood bank'});
 for(const requester_type of Object.keys(requesterTypes))assert.deepEqual(validateRequest({...request,requester_type}),{});
 for(const requester_type of [undefined,null,'','clinic','Individual','blood bank','__proto__','toString',true,[],{}])assert.ok(validateRequest({...request,requester_type}).requester_type,'invalid requester type must be rejected');
 for(const units_required of [1,2,2147483647,'1','12','0002','2147483647'])assert.deepEqual(validateRequest({...request,units_required}),{},'whole units must be accepted');
 for(const units_required of [undefined,null,'',' ',0,'0',-1,'-1',1.5,'1.5','1e2','+2','NaN','Infinity',NaN,Infinity,true,false,[],{},2147483648,'2147483648'])assert.ok(validateRequest({...request,units_required}).units_required,'invalid quantity must be rejected');
});
