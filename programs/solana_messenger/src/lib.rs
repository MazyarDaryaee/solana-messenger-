use anchor_lang::prelude::*;

declare_id!("7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA");

pub const MAX_CIPHERTEXT_LEN: usize = 512;

#[program]
pub mod solana_messenger {
    use super::*;

    pub fn register_profile(ctx: Context<RegisterProfile>, encryption_pk: [u8; 32]) -> Result<()> {
        let profile = &mut ctx.accounts.profile;
        profile.owner = ctx.accounts.owner.key();
        profile.encryption_pk = encryption_pk;
        Ok(())
    }

    pub fn send_message(
        ctx: Context<SendMessage>,
        ephemeral_pk: [u8; 32],
        nonce: [u8; 24],
        ciphertext: Vec<u8>,
        reply_to: Option<Pubkey>,
    ) -> Result<()> {
        require!(
            ciphertext.len() <= MAX_CIPHERTEXT_LEN,
            MessengerError::CiphertextTooLong,
        );

        let state = &mut ctx.accounts.sender_state;
        let id = state.next_id;
        state.next_id = state
            .next_id
            .checked_add(1)
            .ok_or(MessengerError::IdOverflow)?;

        let message = &mut ctx.accounts.message;
        message.id = id;
        message.sender = ctx.accounts.sender.key();
        message.receiver = ctx.accounts.receiver.key();
        message.timestamp = Clock::get()?.unix_timestamp;
        message.reply_to = reply_to;
        message.ephemeral_pk = ephemeral_pk;
        message.nonce = nonce;
        message.ciphertext = ciphertext;

        Ok(())
    }

    pub fn delete_message(ctx: Context<DeleteMessage>) -> Result<()> {
        let signer = ctx.accounts.signer.key();
        let message = &ctx.accounts.message;
        require!(
            signer == message.sender || signer == message.receiver,
            MessengerError::Unauthorized,
        );
        Ok(())
    }
}

#[account]
pub struct Profile {
    pub owner: Pubkey,
    pub encryption_pk: [u8; 32],
}

impl Profile {
    pub const SPACE: usize = 8 + 32 + 32;
}

#[account]
pub struct SenderState {
    pub next_id: u64,
}

impl SenderState {
    pub const SPACE: usize = 8 + 8;
}

#[account]
pub struct Message {
    pub id: u64,
    pub sender: Pubkey,
    pub receiver: Pubkey,
    pub timestamp: i64,
    pub reply_to: Option<Pubkey>,
    pub ephemeral_pk: [u8; 32],
    pub nonce: [u8; 24],
    pub ciphertext: Vec<u8>,
}

impl Message {
    pub const SPACE: usize = 8 + 8 + 32 + 32 + 8 + 1 + 32 + 32 + 24 + 4 + MAX_CIPHERTEXT_LEN;
}

#[derive(Accounts)]
pub struct RegisterProfile<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        init_if_needed,
        payer = owner,
        space = Profile::SPACE,
        seeds = [b"profile", owner.key().as_ref()],
        bump,
    )]
    pub profile: Account<'info, Profile>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SendMessage<'info> {
    #[account(mut)]
    pub sender: Signer<'info>,

    /// CHECK: receiver is just a pubkey we tag the message with; no constraints needed.
    pub receiver: UncheckedAccount<'info>,

    #[account(
        init_if_needed,
        payer = sender,
        space = SenderState::SPACE,
        seeds = [b"state", sender.key().as_ref()],
        bump,
    )]
    pub sender_state: Account<'info, SenderState>,

    #[account(
        init,
        payer = sender,
        space = Message::SPACE,
        seeds = [
            b"msg",
            sender.key().as_ref(),
            receiver.key().as_ref(),
            &sender_state.next_id.to_le_bytes(),
        ],
        bump,
    )]
    pub message: Account<'info, Message>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DeleteMessage<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,

    #[account(
        mut,
        close = rent_destination,
        seeds = [
            b"msg",
            message.sender.as_ref(),
            message.receiver.as_ref(),
            &message.id.to_le_bytes(),
        ],
        bump,
    )]
    pub message: Account<'info, Message>,

    /// CHECK: rent is always returned to the original sender who paid for the PDA.
    #[account(mut, address = message.sender)]
    pub rent_destination: UncheckedAccount<'info>,
}

#[error_code]
pub enum MessengerError {
    #[msg("Ciphertext exceeds the maximum allowed length")]
    CiphertextTooLong,
    #[msg("Signer is neither the sender nor the receiver of this message")]
    Unauthorized,
    #[msg("Sender message id counter overflowed")]
    IdOverflow,
}
