/* Form errors read as plain sentences, never class-validator's own text. */
import { ValidationPipe } from '@nestjs/common';
import { IsEmail, IsIn, IsString, Matches, MinLength } from 'class-validator';
import { friendlyValidationError } from '../../src/common/validation-messages';

class MemberDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(10) password!: string;
  @IsIn(['TENANT_ADMIN', 'SUPPORT']) role!: string;
}
class TrnDto {
  @Matches(/^\d{15}$/) trn!: string;
  @IsString() someNewField!: string;
}
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: friendlyValidationError });
const messageOf = async (metatype: new () => object, value: object) => {
  try {
    await pipe.transform(value, { type: 'body', metatype });
    return null;
  } catch (e) {
    return (e as { getResponse(): { message: string } }).getResponse().message;
  }
};

describe('form error messages', () => {
  it('say what to fix, one sentence per field', async () => {
    expect(await messageOf(MemberDto, { email: 'not-an-email', password: 'short', role: 'OWNER' })).toBe(
      'Enter a valid email address. The password needs at least 10 characters. Choose a role.',
    );
  });
  it('explain unknown fields and unlisted fields in plain words', async () => {
    const m = await messageOf(TrnDto, { trn: '123', someNewField: 1, hacker: true });
    expect(m).toBe('The TRN must be exactly 15 digits. Some details are missing or not valid. Check the form and try again. The form sent something unexpected. Refresh the page and try again.');
    expect(m).not.toMatch(/must be an|should not exist|longer than/);
  });
  it('pass valid input through', async () => {
    expect(await messageOf(MemberDto, { email: 'a@b.test', password: 'long-enough-1', role: 'SUPPORT' })).toBeNull();
  });
});
